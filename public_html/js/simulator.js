/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

const Simulator = (function () {
  const MAX_OUTPUT_LINES = 500;
  const STARTUP_TIMEOUT = 30000;
  let panel;
  let boardLoader;
  let worker;
  let startupTimer;
  let settleStartup;
  let generation = 0;
  let ready = false;
  let busy = false;
  let returnFocus;

  function label(key, fallback, params) {
    return t("simulator." + key, params) || fallback;
  }

  function appendMarker(key, fallback, params) {
    appendOutput("\n--- " + label(key, fallback, params) + " ---\n", "info");
  }

  function showTruncationNotice() {
    panel.querySelector("#simulator-truncated").hidden = false;
  }

  function appendOutput(text, className) {
    const output = panel.querySelector("#simulator-output");
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
    if (output.childElementCount + lines.length > MAX_OUTPUT_LINES) {
      showTruncationNotice();
    }
    const fragment = document.createDocumentFragment();
    for (const line of lines.slice(-MAX_OUTPUT_LINES)) {
      const span = document.createElement("span");
      if (className) span.className = className;
      span.textContent = line;
      fragment.appendChild(span);
    }
    output.appendChild(fragment);
    while (output.childElementCount > MAX_OUTPUT_LINES) {
      output.firstElementChild.remove();
    }
    output.scrollTop = output.scrollHeight;
  }

  function setStatus(status, text, summary = "") {
    panel.querySelector(".simulator-status-indicator").className =
      "simulator-status-indicator " + status;
    panel.querySelector("#simulator-status-text").textContent = text;
    panel.querySelector("#simulator-announcement").textContent = summary;
    const stopButton = panel.querySelector("#simulator-stop");
    const statsButton = panel.querySelector("#simulator-show-stats");
    if ((!busy && document.activeElement === stopButton) ||
        ((busy || !ready) && document.activeElement === statsButton)) {
      panel.querySelector("#simulator-close").focus();
    }
    stopButton.disabled = !busy;
    statsButton.disabled = busy || !ready;
    statsButton.title = statsButton.disabled
      ? label("statsWhenIdle", "VM statistics are available after execution finishes.") : "";
    UIManager.updateSimulatorButton(BoardManager.getCurrentBoard());
  }

  function terminateWorker() {
    generation++;
    ready = false;
    busy = false;
    clearTimeout(startupTimer);
    settleStartup?.(false);
    settleStartup = null;
    worker?.terminate();
    worker = null;
  }

  function fail(message) {
    terminateWorker();
    appendOutput("[ERROR] " + message + "\n", "error");
    setStatus("error", message, message);
  }

  function handleEvents(events) {
    for (const event of events) {
      if (event.type === "stdout" || event.type === "stderr") {
        appendOutput(event.text, event.type === "stderr" ? "error" : undefined);
      } else if (event.type === "pixels") {
        window.renderSimulatorPixels?.(event.method, event.args);
      }
    }
  }

  function startWorker(boardName, activeGeneration) {
    return new Promise((resolve) => {
      settleStartup = resolve;
      try {
        const candidate = new Worker("js/simulator-worker.js", { type: "module" });
        worker = candidate;
        const isCurrent = () => activeGeneration === generation && worker === candidate;
        const transportFailed = (event) => {
          if (isCurrent()) fail(event.message || label("transportFailed", "Simulator Worker communication failed."));
        };
        candidate.addEventListener("error", transportFailed);
        candidate.addEventListener("messageerror", transportFailed);
        candidate.addEventListener("message", ({ data }) => {
          if (!isCurrent()) return;
          switch (data.type) {
            case "ready":
              clearTimeout(startupTimer);
              ready = true;
              busy = false;
              setStatus("ready", label("ready", "Simulator ready"));
              settleStartup?.(true);
              settleStartup = null;
              break;
            case "events":
              if (data.truncated) showTruncationNotice();
              handleEvents(data.events);
              break;
            case "done": {
              busy = false;
              const params = { code: data.code };
              const error = label("runtimeError", "Program returned non-zero: " + data.code, params);
              appendMarker("executionEnd", "Execution End (return: " + data.code + ")", params);
              setStatus(data.code === 0 ? "ready" : "error",
                data.code === 0 ? label("ready", "Simulator ready") : error,
                data.code === 0 ? label("completed", "Simulation finished") : error);
              break;
            }
            case "fatal":
              fail(data.message);
              break;
          }
        });
        startupTimer = setTimeout(() => {
          if (isCurrent()) fail(label("startupTimeout", "Simulator Worker startup timed out."));
        }, STARTUP_TIMEOUT);
        const apiUrl = new URL(`boards/${boardName}/api-definitions.js`, document.baseURI).href;
        candidate.postMessage({ type: "init", apiUrl });
      } catch (error) {
        fail(error.message);
      }
    });
  }

  function createPanel() {
    const dialog = document.createElement("dialog");
    dialog.id = "simulator-panel";
    dialog.className = "simulator-panel";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.innerHTML = `
      <div class="simulator-header">
        <span class="simulator-title"></span>
        <div class="simulator-console-buttons">
          <button type="button" id="simulator-stop" class="simulator-close-btn"></button>
          <button type="button" id="simulator-close" class="simulator-close-btn" autofocus></button>
        </div>
      </div>
      <div class="simulator-status">
        <div class="simulator-status-indicator"></div>
        <span id="simulator-status-text"></span>
      </div>
      <div id="simulator-announcement" class="simulator-visually-hidden" aria-live="polite" aria-atomic="true"></div>
      <div id="simulator-board-ui" class="simulator-board-ui"></div>
      <div class="simulator-console">
        <div class="simulator-console-header">
          <span class="simulator-output-title"></span>
          <div class="simulator-console-buttons">
            <button type="button" id="simulator-clear" class="simulator-clear-btn"></button>
            <button type="button" id="simulator-show-stats" class="simulator-stats-btn"></button>
          </div>
        </div>
        <p id="simulator-truncated" class="simulator-truncated" hidden></p>
        <div id="simulator-output" class="simulator-output" tabindex="0"></div>
      </div>`;
    dialog.querySelector("#simulator-stop").addEventListener("click", stop);
    dialog.querySelector("#simulator-close").addEventListener("click", hide);
    dialog.querySelector("#simulator-clear").addEventListener("click", () => {
      dialog.querySelector("#simulator-output").replaceChildren();
      dialog.querySelector("#simulator-truncated").hidden = true;
    });
    dialog.querySelector("#simulator-show-stats").addEventListener("click", showVMStatistics);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      hide();
    });
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      const controls = [...dialog.querySelectorAll("button:not(:disabled), [tabindex='0']")];
      const index = controls.indexOf(document.activeElement);
      if (index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
        event.preventDefault();
        controls[event.shiftKey ? controls.length - 1 : 0]?.focus();
      }
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  function translatePanel() {
    const labels = [
      [".simulator-title", "title", "WebSimulator (Experimental)"],
      [".simulator-output-title", "output", "Simulator Output"],
      ["#simulator-stop", "stop", "Stop"],
      ["#simulator-close", "close", "Close"],
      ["#simulator-clear", "clear", "Clear"],
      ["#simulator-show-stats", "showVMStatistics", "Show VM Statistics"],
      ["#simulator-truncated", "truncated", "Older output was truncated (500-line limit)."],
    ];
    for (const [selector, key, fallback] of labels) {
      panel.querySelector(selector).textContent = t("simulator." + key) || fallback;
    }
    panel.setAttribute("aria-label", panel.querySelector(".simulator-title").textContent);
    panel.querySelector("#simulator-output").setAttribute("aria-label",
      panel.querySelector(".simulator-output-title").textContent);
  }

  function stop() {
    terminateWorker();
    boardLoader.cleanupBoard(null);
    const stopped = label("stopped", "Stopped");
    setStatus("stopped", stopped, stopped);
  }

  function hide() {
    if (!panel?.open) return;
    stop();
    boardLoader.cleanupBoard(panel.querySelector("#simulator-board-ui"));
    panel.close();
    if (returnFocus?.isConnected && !returnFocus.disabled) returnFocus.focus();
    else window.editorView?.focus();
    returnFocus = null;
  }

  function showVMStatistics() {
    if (!ready || busy) return;
    appendMarker("statsHeading", "VM Statistics");
    worker.postMessage({ type: "stats" });
  }

  return {
    isInitialized: () => ready,
    isRunning: () => busy,
    hide,
    showVMStatistics,

    async show(boardName, opener = document.activeElement) {
      const board = BoardManager.getCurrentBoard();
      if (board?.name !== boardName || !BoardManager.hasSimulatorSupport(board)) return false;

      panel ??= createPanel();
      boardLoader ??= new BoardLoader();
      terminateWorker();
      const boardUI = panel.querySelector("#simulator-board-ui");
      boardLoader.cleanupBoard(boardUI);
      const activeGeneration = generation;
      if (!panel.open) {
        returnFocus = opener;
        panel.showModal();
      }
      translatePanel();
      panel.querySelector("#simulator-close").focus();
      busy = true;
      setStatus("loading", label("loading", "Loading simulator..."));
      boardLoader.registerBoard({ id: boardName, path: `boards/${boardName}` });
      const boardReady = await boardLoader.switchBoard(boardName, boardUI);
      if (activeGeneration !== generation) return false;
      if (!boardReady) {
        fail(label("boardFailed", "Failed to load simulator board: " + boardName, { board: boardName }));
        return false;
      }
      return startWorker(boardName, activeGeneration);
    },

    async runFromEditor() {
      if (!ready || busy || !panel.open) return;
      const activeGeneration = generation;
      busy = true;
      setStatus("loading", label("compiling", "Compiling..."));
      try {
        const result = await Compiler.compile(window.editorView.state.doc.toString());
        if (activeGeneration !== generation) return;
        if (!result.success) {
          busy = false;
          appendOutput("[ERROR] " + result.error + "\n", "error");
          const failed = label("compileFailed", "Compilation failed");
          setStatus("error", failed, failed);
          return;
        }

        appendMarker("executionStart", "Execution Start");
        setStatus("running", label("running", "Running bytecode..."));
        worker.postMessage({ type: "run", bytecode: result.bytecode }, [result.bytecode.buffer]);
      } catch (error) {
        if (activeGeneration === generation) fail(error.message);
      }
    },
  };
})();
