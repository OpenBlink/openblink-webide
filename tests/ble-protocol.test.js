/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { describe, it, expect, vi } from "vitest";
import { BLEProtocol } from "../src/app/ble-protocol.js";
import { Config } from "../src/app/config.js";

describe("BLEProtocol packet builders", () => {
  it("builds a data chunk with header and payload", () => {
    const content = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]);
    const buf = BLEProtocol.buildDataChunk(2, 10, content);
    const view = new DataView(buf);
    // Chunk is clamped to remaining bytes (3)
    expect(buf.byteLength).toBe(6 + 3);
    expect(view.getUint8(0)).toBe(0x01);
    expect(String.fromCharCode(view.getUint8(1))).toBe("D");
    expect(view.getUint16(2, true)).toBe(2); // offset
    expect(view.getUint16(4, true)).toBe(3); // size
    expect(Array.from(new Uint8Array(buf, 6))).toEqual([0x30, 0x40, 0x50]);
  });

  it("builds a program command", () => {
    const buf = BLEProtocol.buildProgramCommand(1234, 0xabcd, 2);
    const view = new DataView(buf);
    expect(buf.byteLength).toBe(8);
    expect(view.getUint8(0)).toBe(0x01);
    expect(String.fromCharCode(view.getUint8(1))).toBe("P");
    expect(view.getUint16(2, true)).toBe(1234);
    expect(view.getUint16(4, true)).toBe(0xabcd);
    expect(view.getUint8(6)).toBe(2);
    expect(view.getUint8(7)).toBe(0);
  });

  it("builds reset and reload commands", () => {
    const reset = new DataView(BLEProtocol.buildResetCommand());
    expect(reset.byteLength).toBe(2);
    expect(String.fromCharCode(reset.getUint8(1))).toBe("R");

    const reload = new DataView(BLEProtocol.buildReloadCommand());
    expect(reload.byteLength).toBe(2);
    expect(String.fromCharCode(reload.getUint8(1))).toBe("L");
  });

  it("requests service access for devices matched by name", async () => {
    const requestDevice = vi.fn();
    vi.stubGlobal("navigator", { bluetooth: { requestDevice } });
    try {
      await BLEProtocol.requestDevice();
      expect(requestDevice).toHaveBeenCalledWith({
        filters: [
          { namePrefix: Config.ble.namePrefix },
          { services: [Config.ble.serviceUUID] },
        ],
        optionalServices: [Config.ble.serviceUUID],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("encodes the maximum program length without accepting overflow", () => {
    expect(new DataView(BLEProtocol.buildProgramCommand(65535, 0, 1)).getUint16(2, true)).toBe(65535);
    expect(() => BLEProtocol.buildProgramCommand(65536, 0, 1)).toThrow(RangeError);
  });
});
