import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const source = readFileSync(new URL("../public_html/lib/board-loader.js", import.meta.url), "utf8");

function setup() {
  const scripts = [];
  const window = { BOARD_CONFIG: { name: "XIAO" }, createBoardUI: vi.fn(), cleanupBoardUI: vi.fn() };
  const document = {
    createElement: () => ({ remove: vi.fn() }),
    head: { appendChild: (script) => scripts.push(script) },
  };
  runInNewContext(source, { window, document });
  const loader = new window.BoardLoader();
  loader.registerBoard({ id: "xiao", path: "boards/xiao" });
  return { loader, scripts, window };
}

it("removes a failed script, deduplicates pending loads and retries", async () => {
  const { loader, scripts } = setup();
  const failed = loader.loadScript("board.js");
  expect(loader.loadScript("board.js")).toBe(failed);
  scripts[0].onerror();
  await expect(failed).rejects.toThrow("Failed to load script: board.js");
  expect(scripts[0].remove).toHaveBeenCalledOnce();
  const retry = loader.loadScript("board.js");
  scripts[1].onload();
  await expect(retry).resolves.toBeUndefined();
});

it("does not mount a board after teardown and allows a subsequent open", async () => {
  const { loader, scripts, window } = setup();
  const container = {};
  const stale = loader.switchBoard("xiao", container);
  loader.cleanupBoard(container);
  scripts[0].onload();
  await Promise.resolve();
  scripts[1].onload();
  await expect(stale).resolves.toBe(false);
  expect(window.createBoardUI).not.toHaveBeenCalled();
  await expect(loader.switchBoard("xiao", container)).resolves.toBe(true);
  expect(window.createBoardUI).toHaveBeenCalledWith(container, window.BOARD_CONFIG);
});
