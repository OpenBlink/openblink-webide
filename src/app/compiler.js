/*
 * SPDX-FileCopyrightText: Copyright (c) 2025 ViXion Inc. All Rights Reserved.
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { I18n, t } from "./i18n.js";
import { EventBus } from "./state/event-bus.js";
import {
  isRuntimeReady,
  loadMrbcFactory,
  compileSource,
} from "./mrbc-runtime.js";

// Main-thread facade for the mrbc compiler. Prefers running the compiler in a
// module worker (js/compiler-worker.js) so compilation never blocks the UI;
// falls back to an in-page runtime when workers are unavailable.
export const Compiler = (function () {
  const WORKER_SRC = "js/compiler-worker.js";
  const MRBC_MODULE_SRC = "mrbc/mrbc.js";
  const STARTUP_TIMEOUT = 30000;
  const COMPILE_TIMEOUT = 15000;

  let worker = null;
  let workerReady = false;
  let nextRequestId = 1;
  const pendingRequests = new Map();

  let mrbcModule = null;
  let initializationPromise = null;
  let inPageDiagnostics = null;

  function appendCompilerOutput(text) {
    if (text && text.trim() !== "") {
      EventBus.emit("COMPILER:OUTPUT", { message: text });
    }
  }

  function appendCompilerError(text) {
    if (!text || text.trim() === "") return;
    const prefix =
      typeof I18n !== "undefined"
        ? I18n.t("compiler.errorPrefix") || "Compiler Error: "
        : "Compiler Error: ";
    let errorText = prefix + text;
    if (typeof I18n !== "undefined" && I18n.isEasyJapanese()) {
      errorText = I18n.wrapCompilerError(text);
    }
    EventBus.emit("COMPILER:OUTPUT", { message: errorText });
  }

  function notReadyResult(error) {
    return {
      success: false,
      error:
        error?.message || "mrbc runtime is not ready. Please reload the page and try again.",
      compileTime: 0,
    };
  }

  // Converts the transport-level result from mrbc-runtime / the worker into
  // the localized result shape callers expect.
  function finalizeResult(result, diagnostics) {
    if (result.success) {
      return result;
    }

    const message = typeof result.exitCode === "number"
      ? t("compiler.failed", { code: result.exitCode }) ||
        "mrbc failed with exit code: " + result.exitCode
      : result.errorMessage || result.error || "Compilation failed.";

    return {
      success: false,
      error: [message, ...diagnostics].join("\n"),
      compileTime: result.compileTime || 0,
    };
  }

  function failPendingRequests(message) {
    for (const [, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pending.resolve(finalizeResult({ error: message }, pending.diagnostics));
    }
    pendingRequests.clear();
  }

  function handleWorkerMessage(event) {
    const data = event.data || {};
    const pending = pendingRequests.get(data.id);

    switch (data.type) {
      case "output":
        if (data.id !== undefined && !pending) break;
        pending?.diagnostics.push(data.text);
        appendCompilerOutput(data.text);
        break;
      case "error":
        if (data.id !== undefined && !pending) break;
        pending?.diagnostics.push(data.text);
        appendCompilerError(data.text);
        break;
      case "result": {
        if (pending) {
          pendingRequests.delete(data.id);
          clearTimeout(pending.timer);
          pending.resolve(finalizeResult(data.result, pending.diagnostics));
        }
        break;
      }
    }
  }

  function restartWorker(candidate, message) {
    if (worker !== candidate) return;
    worker = null;
    workerReady = false;
    candidate.terminate();
    failPendingRequests(message);
    void (async () => {
      await initializationPromise?.catch(() => {});
      await initializeRuntime();
    })().catch((error) => appendCompilerError(error.message));
  }

  function initializeWorker() {
    return new Promise((resolve, reject) => {
      const candidate = new Worker(WORKER_SRC, { type: "module" });
      let stopped = false;
      const fail = (message) => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        if (worker === candidate) {
          restartWorker(candidate, message);
        } else {
          candidate.terminate();
          reject(new Error(message));
        }
      };
      const timer = setTimeout(() => fail("Compiler worker startup timed out."), STARTUP_TIMEOUT);
      candidate.addEventListener("message", (event) => {
        if (stopped) return;
        const data = event.data || {};
        if (data.type === "ready") {
          if (worker === candidate) return;
          clearTimeout(timer);
          worker = candidate;
          workerReady = true;
          resolve(candidate);
        } else if (data.type === "init-error") {
          fail(data.message);
        } else {
          handleWorkerMessage(event);
        }
      });
      candidate.addEventListener("error", (errorEvent) => {
        fail(errorEvent.message || "Compiler worker failed.");
      });
      candidate.addEventListener("messageerror", () => fail("Invalid compiler worker message."));
      try {
        candidate.postMessage({ type: "init" });
      } catch (error) {
        fail(error.message);
      }
    });
  }

  async function initializeInPageRuntime() {
    const moduleUrl = new URL(MRBC_MODULE_SRC, window.location.href).href;
    const moduleFactory = await loadMrbcFactory(moduleUrl);
    const moduleInstance = await moduleFactory({
      locateFile: (path) => "mrbc/" + path,
      print: (text) => {
        if (text?.trim()) inPageDiagnostics?.push(text);
        appendCompilerOutput(text);
      },
      printErr: (text) => {
        if (text?.trim()) inPageDiagnostics?.push(text);
        appendCompilerError(text);
      },
    });

    if (!isRuntimeReady(moduleInstance)) {
      throw new Error("mrbc runtime did not expose the required API.");
    }

    return moduleInstance;
  }

  async function initializeRuntime() {
    if (workerReady || isRuntimeReady(mrbcModule)) {
      return;
    }

    if (initializationPromise) {
      return initializationPromise;
    }

    initializationPromise = (async () => {
      if (typeof Worker === "function") {
        try {
          await initializeWorker();
          return;
        } catch (error) {
          appendCompilerOutput(
            "Compiler worker unavailable (" + error.message + "); compiling on the main thread.",
          );
        }
      }
      let timer;
      try {
        mrbcModule = await Promise.race([
          initializeInPageRuntime(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("In-page compiler startup timed out.")), STARTUP_TIMEOUT);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    })();

    try {
      return await initializationPromise;
    } finally {
      initializationPromise = null;
    }
  }

  function compileInWorker(rubyCode) {
    return new Promise((resolve) => {
      const id = nextRequestId++;
      const candidate = worker;
      const timer = setTimeout(() => {
        restartWorker(candidate, "Compiler request timed out.");
      }, COMPILE_TIMEOUT);
      pendingRequests.set(id, { resolve, timer, diagnostics: [] });
      try {
        candidate.postMessage({ type: "compile", id, source: rubyCode });
      } catch (error) {
        restartWorker(candidate, error.message);
      }
    });
  }

  return {
    initialize: initializeRuntime,

    compile: async function (rubyCode) {
      if (workerReady) {
        return compileInWorker(rubyCode);
      }

      if (!isRuntimeReady(mrbcModule)) {
        try {
          await initializeRuntime();
        } catch (error) {
          return notReadyResult(error);
        }
      }

      if (workerReady) {
        return compileInWorker(rubyCode);
      }

      if (!isRuntimeReady(mrbcModule)) {
        return notReadyResult();
      }

      inPageDiagnostics = [];
      try {
        return finalizeResult(compileSource(mrbcModule, rubyCode), inPageDiagnostics);
      } catch (error) {
        return finalizeResult({ error: error.message }, inPageDiagnostics);
      } finally {
        inPageDiagnostics = null;
      }
    },
  };
})();
