/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import createMrubycModule from "../mrubyc/mrubyc.js";

let vm;
let busy = false;
let disposeBoardAPI;
let events = [];
let truncated = false;
let nextFlush = 0;
let flushTimer;

function flush() {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  if (events.length === 0) return;
  self.postMessage(truncated ? { type: "events", events, truncated } : { type: "events", events });
  events = [];
  truncated = false;
  nextFlush = performance.now() + 32;
}

function emit(event) {
  if (events.length === 500) {
    const dropped = events.splice(0, 100);
    truncated ||= dropped.some(({ type }) => type === "stdout" || type === "stderr");
  }
  events.push(event);
  const delay = nextFlush - performance.now();
  if (delay <= 0) flush();
  else if (flushTimer === undefined) flushTimer = setTimeout(flush, delay);
}

self.addEventListener("message", async ({ data }) => {
  try {
    if (data.type === "init") {
      const { definePixelsAPI } = await import(data.apiUrl);
      vm = await createMrubycModule({
        locateFile: (path) => new URL(`../mrubyc/${path}`, import.meta.url).href,
        mrubycOutput: (text) => emit({ type: "stdout", text }),
        mrubycError: (text) => emit({ type: "stderr", text }),
        mrubycOnTaskCreated: () => {
          disposeBoardAPI = definePixelsAPI(vm, (method, args) => {
            emit({ type: "pixels", method, args });
          });
        },
      });
      vm._mrbc_wasm_init();
      flush();
      self.postMessage({ type: "ready" });
    } else if (data.type === "run" && vm && !busy) {
      busy = true;
      const { bytecode } = data;
      let ptr;
      try {
        ptr = vm._malloc(bytecode.length);
        if (!ptr) throw new Error("Memory allocation failed in WebAssembly module.");
        vm.HEAPU8.set(bytecode, ptr);
        const code = await vm.ccall(
          "mrbc_wasm_run", "number", ["number", "number"],
          [ptr, bytecode.length], { async: true },
        );
        flush();
        self.postMessage({ type: "done", code });
      } finally {
        if (ptr) vm._free(ptr);
        disposeBoardAPI?.();
        disposeBoardAPI = undefined;
        busy = false;
      }
    } else if (data.type === "stats" && vm && !busy) {
      vm._mrbc_wasm_print_statistics();
      flush();
    }
  } catch (error) {
    flush();
    self.postMessage({ type: "fatal", message: error.message });
  }
});
