/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Logger } from "./logger.js";
import { NetUtils } from "./net-utils.js";
import { Utils } from "./utils.js";
import { I18n } from "./i18n.js";
import { UIManager } from "./ui-manager.js";
import { FileManager } from "./file-manager.js";

export const BoardManager = (function () {
  const log = Logger.scope("BoardManager");

  let boards = [];
  let currentBoard = null;
  let referenceGeneration = 0;

  async function fetchJSON(url) {
    return NetUtils.fetchWithRetry(url, { parseAs: "json", useCache: true });
  }

  async function fetchText(url) {
    return NetUtils.fetchWithRetry(url, { parseAs: "text", useCache: true });
  }

  async function fetchLocalizedReference(boardName) {
    // Derive the localized file suffix from I18n when available,
    // falling back to the English `.md` default otherwise.
    let suffix = ".md";

    if (
      typeof I18n !== "undefined" &&
      typeof I18n.getLocalizedFileSuffix === "function"
    ) {
      try {
        const localizedSuffix = I18n.getLocalizedFileSuffix();
        if (
          typeof localizedSuffix === "string" &&
          localizedSuffix.trim() !== ""
        ) {
          suffix = localizedSuffix;
        }
      } catch (error) {
        log.error("Failed to get localized file suffix from I18n:", error);
      }
    }

    const localizedPath = `boards/${boardName}/reference${suffix}`;

    const content = await fetchText(localizedPath);
    if (content || suffix === ".md") {
      return { content, englishFallback: false };
    }

    return {
      content: await fetchText(`boards/${boardName}/reference.md`),
      englishFallback: true,
    };
  }

  return {
    loadBoards: async function () {
      const boardList = ["xiao-nrf54l15", "m5stamps3"]; // Add new board names here

      // Fetch all board assets in parallel; Promise.all preserves boardList order.
      const loaded = await Promise.all(
        boardList.map(async (boardName) => {
          const [config, sampleCode] = await Promise.all([
            fetchJSON(`boards/${boardName}/config.json`),
            fetchText(`boards/${boardName}/sample.rb`),
          ]);
          if (!config) return null;
          return {
            name: boardName,
            displayName: config.displayName || config.name,
            manufacturer: config.manufacturer,
            description: config.description,
            sampleCode: sampleCode || "",
            simulator: config.simulator || null,
          };
        }),
      );
      boards.push(...loaded.filter((b) => b !== null));

      if (boards.length > 0) {
        currentBoard = boards[0];
        UIManager.populateBoardSelector(boards);

        if (currentBoard.sampleCode && window.editorView) {
          window.editorView.dispatch({
            changes: {
              from: 0,
              to: window.editorView.state.doc.length,
              insert: currentBoard.sampleCode,
            },
          });
          if (
            typeof FileManager !== "undefined" &&
            typeof FileManager.markClean === "function"
          ) {
            FileManager.markClean();
          }
        }

        // Update reference panel for initial board load
        void this.updateReferencePanel(currentBoard);

        // Update simulator button state for initial board
        UIManager.updateSimulatorButton(currentBoard);
      }

      return boards;
    },

    getCurrentBoard: function () {
      return currentBoard;
    },

    getBoards: function () {
      return boards;
    },

    switchBoard: async function (boardName) {
      const board = boards.find((b) => b.name === boardName);
      if (!board) {
        const errorMsg =
          typeof I18n !== "undefined"
            ? I18n.t("error.boardNotFound", { boardName: boardName })
            : `Error: Board "${boardName}" not found`;
        UIManager.appendToConsole(errorMsg);
        return false;
      }

      if (!FileManager.checkUnsavedChanges()) {
        return false;
      }

      currentBoard = board;
      FileManager.invalidatePendingLoad();

      if (board.sampleCode && window.editorView) {
        window.editorView.dispatch({
          changes: {
            from: 0,
            to: window.editorView.state.doc.length,
            insert: board.sampleCode,
          },
        });
        FileManager.markClean();
      }

      UIManager.updateSimulatorButton(board);
      const switchMsg =
        typeof I18n !== "undefined"
          ? I18n.t("message.boardSwitched", { boardName: board.displayName })
          : `Switched to board: ${board.displayName}`;
      UIManager.appendToConsole(switchMsg);
      void this.updateReferencePanel(board);

      return true;
    },

    hasSimulatorSupport: function (board) {
      return board && board.simulator && board.simulator.enabled === true;
    },

    updateReferencePanel: async function (board) {
      const referenceContent = document.getElementById("reference-content");
      if (!referenceContent || !board) return;

      const generation = ++referenceGeneration;
      referenceContent.textContent = I18n.t("reference.loading") || "Loading reference…";
      const { content, englishFallback } = await fetchLocalizedReference(board.name);
      if (generation !== referenceGeneration || board !== currentBoard) return;

      if (content && englishFallback) {
        const label = document.createElement("p");
        label.className = "info-banner";
        label.textContent = I18n.t("reference.englishFallback") || "Showing the English reference.";
        const reference = document.createElement("div");
        reference.lang = "en";
        reference.innerHTML = this.parseMarkdown(content);
        referenceContent.replaceChildren(label, reference);
      } else if (content) {
        referenceContent.innerHTML = this.parseMarkdown(content);
      } else {
        referenceContent.textContent =
          I18n.t("reference.noDoc") || "No reference documentation available for this board.";
      }
    },

    reloadReferenceForLanguage: async function () {
      if (currentBoard) {
        await this.updateReferencePanel(currentBoard);
      }
    },

    parseMarkdown: function (markdown) {
      // Simple line-oriented markdown parser for headings, lists, paragraphs and inline code
      // XSS safety: applyInlineFormatting() calls Utils.escapeHtml() before any HTML is emitted.
      const lines = markdown.split("\n");
      let html = "";
      let inParagraph = false;
      let inList = false;

      function applyInlineFormatting(text) {
        // Escape HTML first, then apply inline code formatting
        const escaped = Utils.escapeHtml(text);
        return escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
      }

      function closeParagraph() {
        if (inParagraph) {
          html += "</p>";
          inParagraph = false;
        }
      }

      function closeList() {
        if (inList) {
          html += "</ul>";
          inList = false;
        }
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        // Blank line: close paragraphs and lists
        if (trimmed === "") {
          closeParagraph();
          closeList();
          continue;
        }

        // Headings (###, ##, #)
        let headingMatch;
        if ((headingMatch = /^###\s+(.*)$/.exec(line)) !== null) {
          closeParagraph();
          closeList();
          html += "<h4>" + applyInlineFormatting(headingMatch[1]) + "</h4>";
          continue;
        }
        if ((headingMatch = /^##\s+(.*)$/.exec(line)) !== null) {
          closeParagraph();
          closeList();
          html += "<h3>" + applyInlineFormatting(headingMatch[1]) + "</h3>";
          continue;
        }
        if ((headingMatch = /^#\s+(.*)$/.exec(line)) !== null) {
          closeParagraph();
          closeList();
          html += "<h2>" + applyInlineFormatting(headingMatch[1]) + "</h2>";
          continue;
        }

        // List items starting with "* " or "- "
        let listMatch;
        if ((listMatch = /^\s*[\*\-]\s+(.*)$/.exec(line)) !== null) {
          // Start a new list if not currently in one
          if (!inList) {
            closeParagraph();
            html += "<ul>";
            inList = true;
          }
          const itemText = applyInlineFormatting(listMatch[1]);
          html += "<li>" + itemText + "</li>";
          continue;
        }

        // Regular paragraph text
        if (!inParagraph) {
          closeList();
          html += "<p>";
          inParagraph = true;
          html += applyInlineFormatting(line);
        } else {
          // New line within the same paragraph
          html += "<br>" + applyInlineFormatting(line);
        }
      }

      // Close any open blocks at the end
      closeParagraph();
      closeList();

      return html;
    },
  };
})();
