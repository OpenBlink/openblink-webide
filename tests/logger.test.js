/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

it("loads and persists the browser's log level", async () => {
  const localStorage = {
    getItem: vi.fn(() => "info"),
    setItem: vi.fn(),
  };
  vi.stubGlobal("window", { localStorage });
  vi.stubGlobal("document", {});

  const { Logger } = await import("../src/app/logger.js");
  expect(Logger.getLevel()).toBe("info");
  Logger.setLevel("debug");
  expect(localStorage.setItem).toHaveBeenCalledWith(
    "openblink_log_level",
    "debug",
  );
});

it("never accesses global storage outside the browser", async () => {
  const getItem = vi.fn();
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { getItem, setItem });

  const { Logger } = await import("../src/app/logger.js");
  expect(Logger.getLevel()).toBe("warn");
  Logger.setLevel("error");
  expect(Logger.getLevel()).toBe("error");
  expect(getItem).not.toHaveBeenCalled();
  expect(setItem).not.toHaveBeenCalled();
});

it("keeps working when access to browser storage throws", async () => {
  vi.stubGlobal("window", {
    get localStorage() {
      throw new Error("Storage unavailable");
    },
  });
  vi.stubGlobal("document", {});

  const { Logger } = await import("../src/app/logger.js");
  expect(Logger.getLevel()).toBe("warn");
  Logger.setLevel("error");
  expect(Logger.getLevel()).toBe("error");
});
