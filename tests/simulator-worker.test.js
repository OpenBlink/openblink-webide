import { afterEach, expect, it, vi } from "vitest";

const createVM = vi.hoisted(() => vi.fn());
vi.mock("../public_html/mrubyc/mrubyc.js", () => ({ default: createVM }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("flushes a trailing batch while the VM is quiet and cancels the timer on completion", async () => {
  vi.useFakeTimers();
  let handleMessage;
  let hooks;
  let finish;
  const postMessage = vi.fn();
  vi.stubGlobal("self", {
    addEventListener: (_, handler) => { handleMessage = handler; },
    postMessage,
  });
  createVM.mockImplementation(async (options) => {
    hooks = options;
    return {
      _mrbc_wasm_init() {},
      _malloc: () => 1,
      _free() {},
      HEAPU8: new Uint8Array(10),
      ccall: () => new Promise((resolve) => { finish = resolve; }),
    };
  });
  await import("../public_html/js/simulator-worker.js");
  await handleMessage({ data: {
    type: "init", apiUrl: "data:text/javascript,export function definePixelsAPI(){}",
  } });
  const run = handleMessage({ data: { type: "run", bytecode: Uint8Array.of(1) } });
  hooks.mrubycOutput("first");
  hooks.mrubycError("last");
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "events", events: [{ type: "stdout", text: "first" }],
  });
  await vi.advanceTimersByTimeAsync(32);
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "events", events: [{ type: "stderr", text: "last" }],
  });
  hooks.mrubycOutput("before completion");
  finish(0);
  await run;
  expect(postMessage.mock.calls.slice(-2)).toEqual([
    [{ type: "events", events: [{ type: "stdout", text: "before completion" }] }],
    [{ type: "done", code: 0 }],
  ]);
  expect(vi.getTimerCount()).toBe(0);
});
