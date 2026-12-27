/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../src/app/config.js";
import { BLEConnection } from "../src/app/state/ble-connection.js";
import { BLEKnownDevices } from "../src/app/state/ble-known-devices.js";
import { BLEStateMachine as ble } from "../src/app/state/ble-state-machine.js";
import { BLETransfer } from "../src/app/state/ble-transfer.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function mtuValue(raw) {
  const view = new DataView(new ArrayBuffer(2));
  view.setUint16(0, raw, true);
  return view;
}

function fakeGATT(rawMTU = 23) {
  const device = Object.assign(new EventTarget(), { id: "test", name: "OpenBlink test" });
  const consoleChar = Object.assign(new EventTarget(), {
    properties: { notify: true },
    startNotifications: vi.fn(async () => {}),
  });
  const mtuChar = {
    properties: { read: true },
    readValue: vi.fn(async () => mtuValue(rawMTU)),
  };
  const programChar = {
    properties: { write: true, writeWithoutResponse: true },
    writeValueWithoutResponse: vi.fn(async () => {}),
  };
  const characteristics = new Map([
    [Config.ble.consoleCharUUID, consoleChar],
    [Config.ble.mtuCharUUID, mtuChar],
    [Config.ble.programCharUUID, programChar],
  ]);
  const gatt = {
    connected: false,
    connect: vi.fn(async () => {
      gatt.connected = true;
      return gatt;
    }),
    disconnect: vi.fn(() => {
      gatt.connected = false;
      device.dispatchEvent(new Event("gattserverdisconnected"));
    }),
    getPrimaryService: vi.fn(async () => ({
      getCharacteristic: async (uuid) => characteristics.get(uuid),
    })),
  };
  device.gatt = gatt;
  const notify = (message) => {
    consoleChar.value = new TextEncoder().encode(message);
    consoleChar.dispatchEvent(new Event("characteristicvaluechanged"));
  };
  return { device, gatt, mtuChar, programChar, consoleChar, notify };
}

describe("BLE lifecycle", () => {
  let emit;

  beforeEach(() => {
    vi.useFakeTimers();
    emit = vi.fn();
    ble.init({ emit });
  });

  afterEach(() => {
    ble.cleanup();
    vi.useRealTimers();
  });

  it("cancels a pending transfer on unsolicited disconnect and reconnects without duplicating notifications", async () => {
    const { device, gatt, programChar, notify } = fakeGATT();
    const write = deferred();
    programChar.writeValueWithoutResponse.mockReturnValueOnce(write.promise);
    await ble.connect({ device });
    notify("before");

    const transfer = ble.startTransfer(new Uint8Array(30), 2);
    const rejected = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(programChar.writeValueWithoutResponse).toHaveBeenCalledTimes(1);
    gatt.disconnect();
    notify("while disconnected");
    await rejected;
    expect(ble.getState()).toBe("RECONNECTING");

    await vi.advanceTimersByTimeAsync(Config.timeouts.bleReconnectInitialDelay);
    write.reject(new Error("late write failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ble.getState()).toBe("CONNECTED");
    expect(gatt.connected).toBe(true);
    expect(programChar.writeValueWithoutResponse).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalledWith("BLE:TRANSFER_COMPLETE", {});
    notify("after");
    expect(emit.mock.calls.filter(([name]) => name === "BLE:CONSOLE_MESSAGE"))
      .toEqual([
        ["BLE:CONSOLE_MESSAGE", { message: "before" }],
        ["BLE:CONSOLE_MESSAGE", { message: "after" }],
      ]);
    await ble.disconnect();
    expect([ble.getState(), gatt.connected]).toEqual(["DISCONNECTED", false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tears down a GATT connection that resolves after explicit reconnect cancellation", async () => {
    const { device, gatt } = fakeGATT();
    await ble.connect({ device });
    const reconnect = deferred();
    gatt.connect.mockReturnValueOnce(reconnect.promise);
    gatt.disconnect();
    await vi.advanceTimersByTimeAsync(Config.timeouts.bleReconnectInitialDelay);
    expect(gatt.connect).toHaveBeenCalledTimes(2);

    await ble.disconnect();
    expect(ble.getState()).toBe("DISCONNECTED");
    gatt.connected = true;
    reconnect.resolve(gatt);
    await vi.advanceTimersByTimeAsync(0);
    expect([ble.getState(), gatt.connected]).toEqual(["DISCONNECTED", false]);
    expect(emit.mock.calls.filter(([name]) => name === "BLE:CONNECTED")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels reconnect only when forgetting the device being retried", async () => {
    const { device, gatt } = fakeGATT();
    device.forget = vi.fn(async () => {});
    await ble.connect({ device });
    gatt.disconnect();

    const other = { id: "other", forget: vi.fn(async () => {}) };
    await BLEKnownDevices.forget(other);
    expect(ble.getState()).toBe("RECONNECTING");

    await BLEKnownDevices.forget(device);
    expect(device.forget).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(Config.timeouts.bleReconnectInitialDelay);
    expect(gatt.connect).toHaveBeenCalledOnce();
    expect(ble.getState()).toBe("DISCONNECTED");
    expect(ble.getConnectedDeviceId()).toBeNull();
  });

  it("uses DISCONNECTING and catches a synchronous disconnect during transfer", async () => {
    const { device, gatt, programChar } = fakeGATT();
    programChar.writeValueWithoutResponse.mockReturnValueOnce(new Promise(() => {}));
    await ble.connect({ device });
    const transfer = ble.startTransfer(new Uint8Array(1), 1);
    const rejected = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    await ble.disconnect();
    await rejected;
    expect(emit).toHaveBeenCalledWith("BLE:STATE_CHANGED", expect.objectContaining({
      from: "TRANSFERRING", to: "DISCONNECTING",
    }));
    expect([ble.getState(), gatt.connected]).toEqual(["DISCONNECTED", false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes the notification listener when setup fails", async () => {
    const { device, gatt, consoleChar, notify } = fakeGATT();
    consoleChar.startNotifications.mockRejectedValueOnce(new Error("no notifications"));
    await ble.connect({ device });
    notify("failed setup");
    expect([ble.getState(), gatt.connected]).toEqual(["DISCONNECTED", false]);
    expect(emit).not.toHaveBeenCalledWith("BLE:CONSOLE_MESSAGE", expect.anything());
  });

  it("removes its disconnect waiter after timing out", async () => {
    const { device } = fakeGATT();
    const remove = vi.spyOn(device, "removeEventListener");
    const wait = BLEConnection.awaitDisconnect(device, 100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(wait).resolves.toBe("timeout");
    expect(remove).toHaveBeenCalledWith("gattserverdisconnected", expect.any(Function));
  });

  it("prevents heartbeat buildup and serializes a multi-chunk transfer behind the pending read", async () => {
    const { device, mtuChar, programChar } = fakeGATT();
    await ble.connect({ device });
    const read = deferred();
    mtuChar.readValue.mockReturnValueOnce(read.promise);
    await vi.advanceTimersByTimeAsync(2 * Config.timeouts.bleHeartbeatInterval);
    expect(mtuChar.readValue).toHaveBeenCalledTimes(2);

    const progress = vi.fn();
    const payload = Uint8Array.from({ length: 30 }, (_, index) => index);
    const transfer = ble.startTransfer(payload, 2, progress);
    await vi.advanceTimersByTimeAsync(0);
    expect(programChar.writeValueWithoutResponse).not.toHaveBeenCalled();
    read.resolve(mtuValue(23));
    await transfer;
    const packets = programChar.writeValueWithoutResponse.mock.calls.map(([buffer]) => new DataView(buffer));
    expect(packets.map((packet) => String.fromCharCode(packet.getUint8(1)))).toEqual(["D", "D", "D", "P", "L"]);
    expect(packets.slice(0, 3).map((packet) => [packet.getUint16(2, true), packet.getUint16(4, true)]))
      .toEqual([[0, 14], [14, 14], [28, 2]]);
    expect(packets[3].getUint16(2, true)).toBe(payload.length);
    expect(packets[3].getUint8(6)).toBe(2);
    expect(progress.mock.calls).toEqual([[14, 30], [28, 30], [30, 30]]);
    expect(ble.getState()).toBe("CONNECTED");
  });

  it("reconnects instead of writing on a session with a timed-out heartbeat", async () => {
    const { device, gatt, mtuChar, programChar } = fakeGATT();
    await ble.connect({ device });
    mtuChar.readValue.mockReturnValueOnce(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(Config.timeouts.bleHeartbeatInterval);
    const rejected = expect(ble.startTransfer(new Uint8Array(1), 1))
      .rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(Config.timeouts.bleRead);
    await rejected;
    expect([ble.getState(), gatt.connected]).toEqual(["RECONNECTING", false]);
    expect(programChar.writeValueWithoutResponse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(Config.timeouts.bleReconnectInitialDelay);
    expect([ble.getState(), gatt.connected]).toEqual(["CONNECTED", true]);
  });

  it.each([9, 0, 518])("falls back to default MTU on invalid advertised ATT MTU %i", async (raw) => {
    const { device } = fakeGATT(raw);
    await ble.connect({ device });
    expect(ble.getNegotiatedMTU()).toBe(Config.ble.defaultMTU);
  });

  it.each([[0, 1, 20], [65536, 1, 20], [1, 3, 20], [1, 2, 9]])(
    "rejects invalid transfer (length %i, slot %i, MTU %i) before writing",
    async (length, slot, mtu) => {
      const { programChar } = fakeGATT();
      await expect(BLETransfer.run(programChar, new Uint8Array(length), slot, mtu))
        .rejects.toBeInstanceOf(RangeError);
      expect(programChar.writeValueWithoutResponse).not.toHaveBeenCalled();
    },
  );
});
