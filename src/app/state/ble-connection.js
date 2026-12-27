/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Config } from "../config.js";
import { BLEProtocol } from "../ble-protocol.js";
import { Logger } from "../logger.js";
import { BLECommandQueue } from "./ble-command-queue.js";

/**
 * BLEConnection - Handles GATT connection, negotiation, and reconnection.
 *
 * Responsibilities:
 *   - Connect to a BluetoothDevice, obtain service + characteristics, negotiate MTU
 *   - Start console notifications via BLECommandQueue and own listener removal
 *   - Provide AbortSignal-aware helpers so callers can cancel mid-flight
 *   - Schedule exponential-backoff reconnects (clearing any previous timer first)
 *
 * Public API:
 *   BLEConnection.establish(device, signal)          → Promise<ConnectionResult>
 *   BLEConnection.tearDown(device)
 *   BLEConnection.scheduleReconnect(device, attempt, signal, onConnected, onFailed)
 */
export const BLEConnection = (function () {
  const log = Logger.scope("BLEConnection");
  const textDecoder = new TextDecoder();

  /** @type {WeakMap<BluetoothRemoteGATTCharacteristic, Function>} */
  const consoleHandlers = new WeakMap();
  const establishments = new WeakMap();

  /**
   * Validate that a characteristic has the expected properties.
   * Logs a warning for each missing property rather than throwing, so
   * firmware with partial support still works.
   * @param {BluetoothRemoteGATTCharacteristic} char
   * @param {string} name
   * @param {string[]} expected - e.g. ['write', 'writeWithoutResponse']
   */
  function _validateProperties(char, name, expected) {
    for (const prop of expected) {
      if (!char.properties[prop]) {
        log.warn(`${name} is missing property: ${prop}`);
      }
    }
  }

  /**
   * Negotiate the effective MTU with the device.
   * Reads the MTU characteristic; falls back to DEFAULT_MTU on error.
   * @param {BluetoothRemoteGATTCharacteristic} mtuChar
   * @returns {Promise<number>}
   */
  async function _negotiateMTU(mtuChar) {
    try {
      const dataView = await BLECommandQueue.enqueueRead(mtuChar, {
        label: "negotiateMTU",
        timeout: Config.timeouts.bleRead,
      });
      const deviceMTU = dataView.getUint16(0, true);
      const effective = deviceMTU - 3;
      BLEProtocol.validateMTU(effective);
      log.info(`Negotiated MTU: ${effective} (raw=${deviceMTU})`);
      return effective;
    } catch (err) {
      if (err.name === "TimeoutError" || err.name === "AbortError") throw err;
      log.warn("MTU negotiation failed, using default:", err.message);
      return Config.ble.defaultMTU;
    }
  }

  /**
   * Attach a console notification handler to the characteristic.
   * Stores the handler in a WeakMap so the characteristic object is not polluted.
   * @param {BluetoothRemoteGATTCharacteristic} consoleChar
   * @param {Function} onMessage - Called with decoded string on each notification
   */
  async function _startNotifications(consoleChar, onMessage) {
    _removeConsoleHandler(consoleChar);
    const handler = (event) => {
      const value = textDecoder.decode(event.target.value);
      if (onMessage) onMessage(value);
    };
    consoleHandlers.set(consoleChar, handler);
    consoleChar.addEventListener("characteristicvaluechanged", handler);
    await BLECommandQueue.enqueueNotify(consoleChar, {
      start: true,
      label: "startNotifications",
      timeout: Config.timeouts.bleNotificationStart,
    });
  }

  /**
   * Remove the console notification handler.
   * Safe to call multiple times (idempotent).
   * @param {BluetoothRemoteGATTCharacteristic} consoleChar
   */
  function _removeConsoleHandler(consoleChar) {
    if (!consoleChar) return;
    const handler = consoleHandlers.get(consoleChar);
    if (handler) {
      consoleChar.removeEventListener("characteristicvaluechanged", handler);
      consoleHandlers.delete(consoleChar);
    }
  }

  /**
   * Phase 3G: Dump the full GATT service/characteristic structure to the Logger.
   * Only runs when Logger level is 'debug' (e.g. ?debug=ble).
   * Uses getCharacteristics() on every primary service so the output covers
   * services beyond the OpenBlink service as well.
   * @param {BluetoothRemoteGATTServer} server
   * @param {AbortSignal} [signal]
   */
  async function _dumpGATTStructure(server, signal) {
    const diagLog = Logger.scope("Diagnostic");
    if (Logger.getLevel() !== "debug") return;

    try {
      diagLog.debug("=== GATT structure dump ===");
      const services = await server.getPrimaryServices();
      _checkSignalAborted(signal);

      for (const svc of services) {
        diagLog.debug(`Service: ${svc.uuid} (primary=${svc.isPrimary})`);
        try {
          const chars = await svc.getCharacteristics();
          for (const c of chars) {
            const props = Object.keys(c.properties)
              .filter((k) => c.properties[k] === true)
              .join(", ");
            diagLog.debug(`  Char: ${c.uuid} [${props}]`);
          }
        } catch (err) {
          diagLog.debug(
            `  (could not enumerate characteristics: ${err.message})`,
          );
        }
        _checkSignalAborted(signal);
      }
      diagLog.debug("=== end GATT dump ===");
    } catch (err) {
      if (err.name === "AbortError") throw err;
      diagLog.debug("GATT dump failed:", err.message);
    }
  }

  function _checkSignalAborted(signal) {
    if (signal?.aborted) {
      const err = new Error("Operation aborted");
      err.name = "AbortError";
      throw err;
    }
  }

  /**
   * Connect to a BluetoothDevice and set up all characteristics.
   *
   * Throws if the AbortSignal fires before completion.
   *
   * @param {BluetoothDevice} device
   * @param {AbortSignal} [signal]
   * @param {Function} onConsoleMessage - Called for each console notification
   * @returns {Promise<{device, programChar, mtuChar, consoleChar, mtu}>}
   */
  async function establish(device, signal, onConsoleMessage) {
    const previous = establishments.get(device);
    const attempt = (async () => {
      if (previous) await previous.catch(() => {});
      return _establish(device, signal, onConsoleMessage);
    })();
    establishments.set(device, attempt);
    try {
      return await attempt;
    } finally {
      if (establishments.get(device) === attempt) establishments.delete(device);
    }
  }

  async function _establish(device, signal, onConsoleMessage) {
    _checkSignalAborted(signal);
    let consoleChar;
    const onAbort = () => tearDown(device, consoleChar);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await _discover(device, signal, onConsoleMessage, (characteristic) => {
        consoleChar = characteristic;
      });
      _checkSignalAborted(signal);
      return result;
    } catch (error) {
      tearDown(device, consoleChar);
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function _discover(device, signal, onConsoleMessage, setConsoleChar) {
    log.info("Connecting to", device.name);
    const server = await device.gatt.connect();
    _checkSignalAborted(signal);

    // Verify GATT connection is actually established
    if (!server || !server.connected) {
      throw new Error(
        "GATT connection failed: server not connected after connect()",
      );
    }

    const service = await server.getPrimaryService(Config.ble.serviceUUID);
    _checkSignalAborted(signal);

    const [consoleChar, programChar, mtuChar] = await Promise.all([
      service.getCharacteristic(Config.ble.consoleCharUUID),
      service.getCharacteristic(Config.ble.programCharUUID),
      service.getCharacteristic(Config.ble.mtuCharUUID),
    ]);
    _checkSignalAborted(signal);

    _validateProperties(programChar, "programChar", [
      "write",
      "writeWithoutResponse",
    ]);
    _validateProperties(consoleChar, "consoleChar", ["notify"]);
    _validateProperties(mtuChar, "mtuChar", ["read"]);

    // Phase 3G: full GATT dump when debug logging is enabled (?debug=ble)
    await _dumpGATTStructure(server, signal);
    _checkSignalAborted(signal);

    const mtu = await _negotiateMTU(mtuChar);
    _checkSignalAborted(signal);

    setConsoleChar(consoleChar);
    await _startNotifications(consoleChar, onConsoleMessage);
    _checkSignalAborted(signal);
    if (!server.connected) throw new Error("GATT disconnected during setup");

    log.info(`Connected: ${device.name}, MTU=${mtu}`);
    return { device, programChar, mtuChar, consoleChar, mtu };
  }

  /**
   * Tear down a GATT connection cleanly.
   * Removes the notification listener; disconnecting stops notifications.
   * @param {BluetoothDevice} device
   * @param {BluetoothRemoteGATTCharacteristic} [consoleChar]
   */
  function tearDown(device, consoleChar) {
    _removeConsoleHandler(consoleChar);
    try {
      if (device?.gatt?.connected) device.gatt.disconnect();
    } catch (error) {
      log.warn("GATT disconnect failed:", error.message);
    }
  }

  /**
   * Wait for the gattserverdisconnected event with a timeout.
   * @param {BluetoothDevice} device
   * @param {number} timeoutMs
   * @returns {Promise<'event'|'timeout'>}
   */
  function awaitDisconnect(device, timeoutMs) {
    return new Promise((resolve) => {
      // Guard: device may be null if handleDisconnect ran concurrently during tearDown
      if (!device) {
        log.warn("awaitDisconnect: device is null, resolving as timeout");
        resolve("timeout");
        return;
      }

      const settle = (outcome) => {
        clearTimeout(timer);
        device.removeEventListener("gattserverdisconnected", handler);
        resolve(outcome);
      };
      const handler = () => settle("event");
      const timer = setTimeout(() => settle("timeout"), timeoutMs);
      device.addEventListener("gattserverdisconnected", handler);
    });
  }

  /**
   * Schedule a single reconnect attempt with exponential-backoff delay.
   * Calls onConnected on success or onFailed on failure — never retries
   * internally.  Retry orchestration (attempt counting, max-attempts check)
   * is the caller's responsibility (BLEStateMachine._scheduleReconnect).
   *
   * @param {BluetoothDevice} device
   * @param {number} attempt - 1-based attempt number (used only for delay calc + logging)
   * @param {AbortSignal} [signal]
   * @param {Function} onConsoleMessage
   * @param {Function} onConnected  - Called with ConnectionResult on success
   * @param {Function} onFailed     - Called with Error on failure
   * @returns {{ cancel: Function }} Object with cancel helper
   */
  function scheduleReconnect(
    device,
    attempt,
    signal,
    onConsoleMessage,
    onConnected,
    onFailed,
  ) {
    const delay =
      Config.timeouts.bleReconnectInitialDelay * Math.pow(2, attempt - 1);
    log.info(`Reconnect scheduled: attempt=${attempt}, delay=${delay}ms`);

    let timerId = null;

    timerId = setTimeout(async () => {
      if (signal && signal.aborted) {
        log.info("Reconnect cancelled (aborted)");
        return;
      }
      try {
        const result = await establish(device, signal, onConsoleMessage);
        if (signal?.aborted) {
          tearDown(result.device, result.consoleChar);
          return;
        }
        onConnected(result);
      } catch (err) {
        if (signal?.aborted) return;
        log.warn(`Reconnect attempt ${attempt} failed:`, err.message);
        onFailed(err);
      }
    }, delay);

    return {
      cancel() {
        clearTimeout(timerId);
        timerId = null;
      },
    };
  }

  return Object.freeze({
    establish,
    tearDown,
    awaitDisconnect,
    scheduleReconnect,
  });
})();
