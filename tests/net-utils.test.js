import { afterEach, expect, it, vi } from "vitest";
import { NetUtils } from "../src/app/net-utils.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["json", "text", "arrayBuffer"])("aborts a stalled %s body after headers", async (parseAs) => {
  vi.useFakeTimers();
  const parse = vi.fn((signal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  vi.stubGlobal("fetch", vi.fn(async (_, { signal }) => ({
    ok: true,
    [parseAs]: () => parse(signal),
  })));

  const result = NetUtils.fetchWithRetry("/stall", { parseAs, timeout: 100, maxAttempts: 1 });
  await vi.advanceTimersByTimeAsync(99);
  expect(parse).toHaveBeenCalledOnce();
  expect(parse.mock.calls[0][0].aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBeNull();
  expect(parse.mock.calls[0][0].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("returns a parsed response and removes the timer on success", async () => {
  vi.useFakeTimers();
  const body = { ok: true };
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => body }));
  await expect(NetUtils.fetchWithRetry("/ok", { parseAs: "json" })).resolves.toEqual(body);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([400, 403, 404])("does not retry permanent HTTP %s responses", async (status) => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ({ ok: false, status }));
  vi.stubGlobal("fetch", fetch);
  await expect(NetUtils.fetchWithRetry("/missing")).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([408, 429, 503])("retries transient HTTP %s responses", async (status) => {
  vi.useFakeTimers();
  const response = { ok: true };
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false, status }).mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetch);
  const result = NetUtils.fetchWithRetry("/transient");
  await vi.runAllTimersAsync();
  await expect(result).resolves.toBe(response);
  expect(fetch).toHaveBeenCalledTimes(2);
});
