/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { UIManager } from "./ui-manager.js";
import { t } from "./i18n.js";

export const FileManager = (function () {
  let editorView = null;
  let currentFile = null;
  let isDirty = false;
  let loadGeneration = 0;

  function setupChangeTracking() {
    if (editorView) {
      window.addEventListener("openblink:editor-doc-changed", (event) => {
        if (event.detail.view !== editorView) return;
        isDirty = true;
        loadGeneration++;
      });
    }
  }

  function setupBeforeUnload() {
    window.addEventListener("beforeunload", (e) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
  }

  return {
    initialize: function (editorInstance) {
      editorView = editorInstance;
      setupChangeTracking();
      setupBeforeUnload();
    },

    loadFile: function () {
      if (!this.checkUnsavedChanges()) {
        return;
      }
      const generation = ++loadGeneration;

      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".rb";

      input.onchange = (e) => {
        const file = e.target.files[0];
        if (!file || generation !== loadGeneration) return;

        if (!file.name.endsWith(".rb")) {
          UIManager.appendToConsole("Error: Please select a .rb file");
          return;
        }

        const reader = new FileReader();
        reader.onload = (event) => {
          if (generation !== loadGeneration) return;
          const content = event.target.result;
          if (editorView) {
            editorView.dispatch({
              changes: {
                from: 0,
                to: editorView.state.doc.length,
                insert: content,
              },
            });
            currentFile = file.name;
            isDirty = false;
            this.updateFilenameInput();
            UIManager.appendToConsole(`Loaded file: ${file.name}`);
          }
        };
        reader.onerror = () => {
          if (generation !== loadGeneration) return;
          UIManager.appendToConsole("Error: Failed to read file");
        };
        reader.readAsText(file);
      };

      input.click();
    },

    invalidatePendingLoad: function () {
      loadGeneration++;
    },

    saveFile: function () {
      if (!editorView) return;

      const filenameInput = document.getElementById("filename-input");
      let filename = filenameInput ? filenameInput.value.trim() : "";

      if (!filename) {
        filename = "program.rb";
      }
      if (!filename.endsWith(".rb")) {
        filename += ".rb";
      }

      const content = editorView.state.doc.toString();
      const blob = new Blob([content], { type: "text/plain" });
      const url = URL.createObjectURL(blob);

      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      currentFile = filename;
      isDirty = false;
      UIManager.appendToConsole(`Downloaded file: ${filename}`);
    },

    checkUnsavedChanges: function () {
      if (isDirty) {
        return confirm(t("editor.confirmDiscard") || "You have unsaved changes. Do you want to continue?");
      }
      return true;
    },

    markClean: function () {
      isDirty = false;
    },

    isDirty: function () {
      return isDirty;
    },

    getCurrentFileName: function () {
      return currentFile;
    },

    updateFilenameInput: function () {
      const filenameInput = document.getElementById("filename-input");
      if (filenameInput) {
        filenameInput.value = currentFile || "program.rb";
      }
    },

    setCurrentFileName: function (name) {
      currentFile = name;
      this.updateFilenameInput();
    },
  };
})();
