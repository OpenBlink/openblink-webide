import { afterEach, beforeEach, expect, it, vi } from "vitest";

let workers;
let Compiler;

class FakeWorker extends EventTarget {
  postMessage = vi.fn();
  terminate = vi.fn();

  constructor() {
    super();
    workers.push(this);
  }

  message(data) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  workers = [];
  vi.stubGlobal("Worker", FakeWorker);
  ({ Compiler } = await import("../src/app/compiler.js"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("bounds startup, terminates the stalled worker and retries with a fresh one", async () => {
  const ready = Compiler.initialize();
  await vi.advanceTimersByTimeAsync(30000);
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers).toHaveLength(2);
  workers[0].message({ type: "ready" });
  workers[1].message({ type: "ready" });
  await ready;
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds compile, fails affected callers and recovers on a fresh worker", async () => {
  const ready = Compiler.initialize();
  workers[0].message({ type: "ready" });
  await ready;
  const first = Compiler.compile("puts 1");
  const second = Compiler.compile("puts 2");
  await vi.advanceTimersByTimeAsync(15000);
  for (const result of await Promise.all([first, second])) {
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/timed out/) });
  }
  expect(workers[0].terminate).toHaveBeenCalledOnce();

  const next = Compiler.compile("");
  workers[1].message({ type: "ready" });
  await vi.advanceTimersByTimeAsync(0);
  const request = workers[1].postMessage.mock.lastCall[0];
  expect(request).toMatchObject({ type: "compile", source: "" });
  const result = { success: true, bytecode: Uint8Array.of(1) };
  workers[1].message({ type: "result", id: request.id, result });
  await expect(next).resolves.toEqual(result);
  expect(vi.getTimerCount()).toBe(0);
});

it("routes diagnostics by request ID and restarts on messageerror", async () => {
  const ready = Compiler.initialize();
  workers[0].message({ type: "ready" });
  await ready;
  const invalid = Compiler.compile("def foo");
  const other = Compiler.compile("puts 1");
  const [, [{ id }], [{ id: otherId }]] = workers[0].postMessage.mock.calls;
  workers[0].message({ type: "error", id, text: "temp.rb:1: syntax error" });
  workers[0].message({ type: "output", id: otherId, text: "other request" });
  workers[0].message({ type: "result", id, result: { success: false, exitCode: 1 } });
  const result = await invalid;
  expect(result.error).toContain("temp.rb:1: syntax error");
  expect(result.error).not.toContain("other request");
  workers[0].dispatchEvent(new Event("messageerror"));
  await expect(other).resolves.toMatchObject({ success: false, error: expect.stringMatching(/Invalid compiler worker message/) });
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  workers[1].message({ type: "ready" });
});
