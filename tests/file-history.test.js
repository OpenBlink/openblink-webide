import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileManager } from "../src/app/file-manager.js";
import { HistoryManager } from "../src/app/history-manager.js";
import { UIManager } from "../src/app/ui-manager.js";
import { I18n } from "../src/app/i18n.js";

let editor;
let input;
let readers;
let readFile;
let report;
let confirmDiscard;

beforeEach(() => {
  const browser = new EventTarget();
  vi.stubGlobal("window", browser);
  confirmDiscard = vi.fn(() => true);
  vi.stubGlobal("confirm", confirmDiscard);
  readers = [];
  vi.stubGlobal("FileReader", class {
    constructor() { readers.push(this); }
    readAsText() {}
  });
  vi.stubGlobal("document", {
    createElement: () => (input = { click: vi.fn() }),
    getElementById: () => null,
  });
  editor = {
    state: { doc: "old" },
    dispatch: vi.fn(({ changes }) => {
      editor.state.doc = changes.insert;
      browser.dispatchEvent(new CustomEvent("openblink:editor-doc-changed", { detail: { view: editor } }));
    }),
  };
  browser.editorView = editor;
  FileManager.initialize(editor);
  FileManager.markClean();
  readFile = () => {
    FileManager.loadFile();
    input.onchange({ target: { files: [{ name: "program.rb" }] } });
    return readers.at(-1);
  };
  report = vi.spyOn(UIManager, "appendToConsole").mockImplementation(() => {});
  vi.spyOn(I18n, "t").mockImplementation((key) => key);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("applies only the newest file and preserves edits and board changes", () => {
  const first = readFile();
  const second = readFile();
  first.onload({ target: { result: "stale file" } });
  expect(editor.dispatch).not.toHaveBeenCalled();
  second.onload({ target: { result: "" } });
  expect(editor.state.doc).toBe("");

  const beforeEdit = readFile();
  editor.dispatch({ changes: { insert: "new edit" } });
  beforeEdit.onload({ target: { result: "stale edit" } });
  expect(editor.state.doc).toBe("new edit");

  const beforeSwitch = readFile();
  FileManager.invalidatePendingLoad();
  beforeSwitch.onload({ target: { result: "stale board" } });
  expect(editor.state.doc).toBe("new edit");
});

it("preserves valid history after quota failure and logs only successful restores", () => {
  vi.stubGlobal("sessionStorage", {
    getItem: () => JSON.stringify({ version: 2, items: [
      null,
      { id: "invalid", code: "bad", timestamp: 1, metadata: { slot: "<img>" } },
      { id: "valid", code: "previous", timestamp: 2, metadata: { slot: 1 } },
    ] }),
    setItem: () => { throw new DOMException("Full", "QuotaExceededError"); },
  });
  HistoryManager.initialize();
  const id = HistoryManager.createCheckpoint("next", { slot: 2 });
  expect(HistoryManager.getHistory().map((entry) => entry.id)).toEqual(["valid", id]);
  expect(report).toHaveBeenCalledWith("history.saveFailed");

  editor.dispatch({ changes: { insert: "dirty" } });
  confirmDiscard.mockReturnValueOnce(false);
  report.mockClear();
  expect(HistoryManager.restoreCheckpoint(id)).toBeNull();
  expect(editor.state.doc).toBe("dirty");
  expect(report).not.toHaveBeenCalled();
  expect(HistoryManager.restoreCheckpoint(id)).toBe("previous");
  expect(editor.state.doc).toBe("previous");
  expect(report).toHaveBeenCalledWith("history.restoredBefore");
});

it("persists the newest checkpoints that fit without trimming in-memory history", () => {
  let stored = JSON.stringify({ version: 2, items: [
    { id: "old", code: "old", timestamp: 1, metadata: { slot: 1 } },
    { id: "recent", code: "recent", timestamp: 2, metadata: { slot: 2 } },
  ] });
  vi.stubGlobal("sessionStorage", {
    getItem: () => stored,
    setItem: (_, value) => {
      if (JSON.parse(value).items.length > 2) throw new DOMException("Full", "QuotaExceededError");
      stored = value;
    },
  });
  HistoryManager.initialize();
  const newest = HistoryManager.createCheckpoint("newest", { slot: 1 });
  expect(HistoryManager.getHistory().map(({ id }) => id)).toEqual(["old", "recent", newest]);
  expect(report).not.toHaveBeenCalled();
  expect(JSON.parse(stored).items[0]).toMatchObject({ id: "recent", code: "recent", snapshot: true });
  expect(HistoryManager.restoreCheckpoint("recent")).toBe("old");
  HistoryManager.initialize();
  expect(HistoryManager.getHistory().map(({ id }) => id)).toEqual(["recent", newest]);
  expect(HistoryManager.restoreCheckpoint("recent")).toBe("recent");
  expect(editor.state.doc).toBe("recent");
  expect(report).toHaveBeenLastCalledWith("history.restoredSnapshot");
});

it("clears history only after confirmation and does not prompt when empty", () => {
  const setItem = vi.fn();
  vi.stubGlobal("sessionStorage", {
    getItem: () => JSON.stringify({ version: 2, items: [
      { id: "base", code: "puts 42", timestamp: 1, metadata: { slot: 1 } },
    ] }),
    setItem,
  });
  HistoryManager.initialize();
  confirmDiscard.mockReturnValueOnce(false);
  HistoryManager.clearHistory();
  expect(confirmDiscard).toHaveBeenLastCalledWith("history.confirmClear");
  expect(HistoryManager.getHistory()).toHaveLength(1);
  expect(setItem).not.toHaveBeenCalled();
  HistoryManager.clearHistory();
  expect(HistoryManager.getHistory()).toEqual([]);
  expect(setItem).toHaveBeenCalledWith("openblink_history", '{"version":2,"items":[]}');
  expect(report).toHaveBeenCalledWith("history.cleared");
  HistoryManager.clearHistory();
  expect(confirmDiscard).toHaveBeenCalledTimes(2);
});
