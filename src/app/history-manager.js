/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Logger } from "./logger.js";
import { Utils } from "./utils.js";
import { UIManager } from "./ui-manager.js";
import { FileManager } from "./file-manager.js";
import { I18n, t } from "./i18n.js";

export const HistoryManager = (function () {
  const log = Logger.scope("HistoryManager");
  const STORAGE_KEY = "openblink_history";
  const STORAGE_VERSION = 2;
  const MAX_CHECKPOINTS = 20;
  let history = [];

  function computeDiff(oldCode, newCode) {
    const oldLines = oldCode.split("\n");
    const newLines = newCode.split("\n");
    const diff = [];
    const maxLines = Math.max(oldLines.length, newLines.length);

    for (let i = 0; i < maxLines; i++) {
      const oldLine = oldLines[i];
      const newLine = newLines[i];

      if (oldLine === undefined) {
        diff.push({ type: "add", line: i + 1, content: newLine });
      } else if (newLine === undefined) {
        diff.push({ type: "remove", line: i + 1, content: oldLine });
      } else if (oldLine !== newLine) {
        diff.push({ type: "remove", line: i + 1, content: oldLine });
        diff.push({ type: "add", line: i + 1, content: newLine });
      }
    }

    return diff;
  }

  function loadHistory() {
    try {
      const stored = sessionStorage.getItem(STORAGE_KEY);
      if (!stored) return;
      const parsed = JSON.parse(stored);
      const legacy = Array.isArray(parsed);
      const items = legacy ? parsed : parsed?.version === STORAGE_VERSION ? parsed.items : null;
      const seen = new Set();
      history = [];
      if (!Array.isArray(items)) return;
      for (const item of items.slice(-MAX_CHECKPOINTS)) {
        if (typeof item?.id !== "string" || !item.id || seen.has(item.id) ||
            !Number.isFinite(item.timestamp) || !Number.isFinite(new Date(item.timestamp).getTime()) ||
            typeof item.code !== "string" ||
            (item.metadata?.slot !== 1 && item.metadata?.slot !== 2)) continue;
        const code = legacy ? Utils.unescapeHtml(item.code) : item.code;
        const snapshot = history.length === 0 && item.snapshot === true;
        const diff = !snapshot && Array.isArray(item.diff) && item.diff.every((entry) =>
          (entry?.type === "add" || entry?.type === "remove") && typeof entry.content === "string",
        ) ? item.diff : computeDiff(history.at(-1)?.code || "", code);
        seen.add(item.id);
        history.push({ id: item.id, timestamp: item.timestamp, code, diff,
          snapshot, metadata: { slot: item.metadata.slot } });
      }
    } catch (e) {
      log.error("Failed to load history:", e);
      history = [];
    }
  }

  function saveHistory() {
    let start = 0;
    for (;;) {
      const items = history.slice(start);
      if (items[0] && (start > 0 || items[0].snapshot)) {
        items[0] = { ...items[0], snapshot: true, diff: undefined };
      }
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, items }));
        return true;
      } catch (e) {
        if (e.name === "QuotaExceededError" && items.length > 1) {
          start++;
          continue;
        }
        log.error("Failed to save history:", e);
        UIManager.appendToConsole(t("history.saveFailed"));
        return false;
      }
    }
  }

  function formatTimestamp(timestamp) {
    const date = new Date(timestamp);
    const language = I18n.getLanguage();
    return date.toLocaleTimeString(language === "ja-easy" ? "ja" : language, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function renderDiff(diff) {
    if (diff.length === 0) {
      return `<div class="diff-empty">${Utils.escapeHtml(t("history.noChanges"))}</div>`;
    }

    let html = '<div class="diff-view">';
    const maxDiffLines = 6;
    const displayDiff = diff.slice(0, maxDiffLines);

    for (const item of displayDiff) {
      const escapedContent = Utils.escapeHtml(item.content);
      const truncatedContent =
        escapedContent.length > 40
          ? escapedContent.substring(0, 40) + "..."
          : escapedContent;

      if (item.type === "add") {
        html += `<div class="diff-line diff-add">+ ${truncatedContent}</div>`;
      } else {
        html += `<div class="diff-line diff-remove">- ${truncatedContent}</div>`;
      }
    }

    if (diff.length > maxDiffLines) {
      html += `<div class="diff-more">${Utils.escapeHtml(t("history.moreChanges", { count: diff.length - maxDiffLines }))}</div>`;
    }

    html += "</div>";
    return html;
  }

  function getStorageUsage() {
    try {
      const stored = sessionStorage.getItem(STORAGE_KEY);
      const usedBytes = stored ? new Blob([stored]).size : 0;
      // SessionStorage typically has 5MB limit
      const totalBytes = 5 * 1024 * 1024;
      return {
        used: usedBytes,
        total: totalBytes,
        percentage: Math.min(100, (usedBytes / totalBytes) * 100),
      };
    } catch (e) {
      return { used: 0, total: 5 * 1024 * 1024, percentage: 0 };
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  function renderStorageBar() {
    const storage = getStorageUsage();
    const barColor =
      storage.percentage > 80
        ? "#e74c3c"
        : storage.percentage > 60
          ? "#f39c12"
          : "#3498db";

    return `
      <div class="storage-bar-container">
        <div class="storage-bar-label">${Utils.escapeHtml(t("history.storage", {
          used: formatBytes(storage.used), total: formatBytes(storage.total),
        }))}</div>
        <div class="storage-bar-track">
          <div class="storage-bar-fill" style="width: ${storage.percentage}%; background-color: ${barColor};"></div>
        </div>
      </div>
    `;
  }

  function renderHistory() {
    const panel = document.getElementById("history-panel");
    if (!panel) return;

    const restoreClearFocus = document.activeElement === panel.querySelector(".history-clear-btn");
    panel.innerHTML = `<div class="history-header"><h2 class="history-title" tabindex="-1">${Utils.escapeHtml(t("history.title"))}</h2>
      ${renderStorageBar()}<button type="button" class="history-clear-btn secondary"></button></div>`;
    const clearButton = panel.querySelector(".history-clear-btn");
    clearButton.textContent = t("history.clear") || "Clear history";
    clearButton.disabled = history.length === 0;
    clearButton.addEventListener("click", () => {
      HistoryManager.clearHistory();
    });
    if (restoreClearFocus && clearButton.disabled) panel.querySelector(".history-title").focus();
    const list = document.createElement("div");
    panel.appendChild(list);
    if (history.length === 0) {
      list.className = "history-empty";
      list.textContent = t("history.empty");
      return;
    }
    list.className = "history-list";
    for (const checkpoint of history.slice().reverse()) {
      const item = document.createElement("div");
      item.className = "history-item";
      item.dataset.id = checkpoint.id;
      item.innerHTML = `<div class="history-item-header">
        <span class="history-time"></span><span class="history-slot"></span>
      </div>${renderDiff(checkpoint.diff)}
      <button type="button" class="history-restore-btn"></button>`;
      item.querySelector(".history-time").textContent = formatTimestamp(checkpoint.timestamp);
      item.querySelector(".history-slot").textContent = t("history.slot", { slot: checkpoint.metadata.slot });
      const button = item.querySelector(".history-restore-btn");
      button.dataset.checkpointId = checkpoint.id;
      button.textContent = t("history.restore");
      list.appendChild(item);
    }

    // Use true event delegation: attach a single click handler to the panel
    if (!panel.dataset.restoreDelegationBound) {
      panel.addEventListener("click", function (event) {
        const btn = event.target.closest(".history-restore-btn");
        if (!btn || !panel.contains(btn)) {
          return;
        }
        const checkpointId = btn.getAttribute("data-checkpoint-id");
        HistoryManager.restoreCheckpoint(checkpointId);
      });
      panel.dataset.restoreDelegationBound = "true";
    }
  }

  return {
    render: renderHistory,

    initialize: function () {
      loadHistory();
      renderHistory();
    },

    createCheckpoint: function (code, metadata) {
      const lastCheckpoint =
        history.length > 0 ? history[history.length - 1] : null;
      const lastCode = lastCheckpoint ? lastCheckpoint.code : "";

      if (lastCode === code) {
        return null;
      }

      const diff = computeDiff(lastCode, code);

      const checkpoint = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        timestamp: Date.now(),
        code: code,
        diff: diff,
        metadata: {
          slot: metadata?.slot === 1 ? 1 : 2,
        },
      };

      history.push(checkpoint);

      while (history.length > MAX_CHECKPOINTS) {
        history.shift();
      }

      saveHistory();
      renderHistory();

      return checkpoint.id;
    },

    restoreCheckpoint: function (checkpointId) {
      const checkpointIndex = history.findIndex((c) => c.id === checkpointId);
      if (checkpointIndex === -1) {
        UIManager.appendToConsole(t("history.notFound"));
        return null;
      }

      const editor = window.editorView;
      if (!editor || !FileManager.checkUnsavedChanges()) return null;
      const checkpoint = history[checkpointIndex];
      const code = checkpoint.snapshot ? checkpoint.code : history[checkpointIndex - 1]?.code ?? "";
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: code } });
      const message = checkpoint.snapshot ? "history.restoredSnapshot"
        : checkpointIndex === 0 ? "history.restoredEmpty" : "history.restoredBefore";
      UIManager.appendToConsole(t(message, { time: formatTimestamp(checkpoint.timestamp) }));
      return code;
    },

    getHistory: function () {
      return history.map((c) => ({
        id: c.id,
        timestamp: c.timestamp,
        metadata: c.metadata,
      }));
    },

    clearHistory: function () {
      if (history.length === 0 ||
          !confirm(t("history.confirmClear") || "Clear all build history?")) return;
      history = [];
      saveHistory();
      renderHistory();
      UIManager.appendToConsole(t("history.cleared"));
    },
  };
})();
