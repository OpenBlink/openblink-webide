/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Config } from "../config.js";
import { Logger } from "../logger.js";

/**
 * BLECommandQueue - Serializes BLE GATT operations to prevent "GATT operation already in progress" errors.
 *
 * All write/read/notify operations are chained via a promise tail so that at most
 * one GATT operation is in-flight at a time.  Each operation carries an individual
 * timeout.  Errors (including timeouts) are propagated to the caller's promise;
 * the internal tail always settles so subsequent operations are not blocked.
 * A timeout invalidates the queue; callers must tear down the GATT session
 * before retrying because the underlying operation cannot be cancelled.
 *
 * Public API:
 *   BLECommandQueue.enqueueWrite(char, buffer, opts)  → Promise<void>
 *   BLECommandQueue.enqueueRead(char, opts)            → Promise<DataView>
 *   BLECommandQueue.enqueueNotify(char, opts)          → Promise<void>
 *   BLECommandQueue.clear({ reason })
 *   BLECommandQueue.size()                             → number
 */
export const BLECommandQueue = (function () {
  const log = Logger.scope("BLECommandQueue");

  let tail = Promise.resolve();
  const pending = new Set();

  /**
   * Enqueue an operation onto the serial tail.
   * @param {Function} fn - Async operation factory
   * @param {number} timeoutMs
   * @param {string} label
   * @returns {Promise<any>}
   */
  function _enqueue(fn, timeoutMs, label) {
    const previous = tail;
    const promise = new Promise((resolve, reject) => {
      let timer;
      const finish = (settle, result) => {
        if (!pending.delete(cancel)) return;
        clearTimeout(timer);
        settle(result);
      };
      const cancel = (error) => finish(reject, error);
      pending.add(cancel);

      void previous.then(async () => {
        if (!pending.has(cancel)) return;
        timer = setTimeout(() => {
          const error = new Error(`BLE operation timed out after ${timeoutMs}ms: ${label}`);
          error.name = "TimeoutError";
          cancel(error);
          clear({ reason: label, error });
        }, timeoutMs);

        try {
          finish(resolve, await fn());
        } catch (error) {
          finish(reject, error);
        }
      });
    });
    tail = promise.catch(() => {});
    return promise;
  }

  /**
   * Choose the best write method based on characteristic properties.
   * @param {BluetoothRemoteGATTCharacteristic} char
   * @param {ArrayBuffer} buffer
   * @param {'auto'|'response'|'no-response'} mode
   * @returns {Promise<void>}
   */
  function _doWrite(char, buffer, mode) {
    if (mode === "response") {
      return char.writeValueWithResponse(buffer);
    }
    if (mode === "no-response") {
      return char.writeValueWithoutResponse(buffer);
    }
    // auto: prefer writeWithoutResponse when the property is available
    if (char.properties && char.properties.writeWithoutResponse) {
      return char.writeValueWithoutResponse(buffer);
    }
    if (char.properties && char.properties.write) {
      return char.writeValueWithResponse(buffer);
    }
    // Fallback for older browsers that only have writeValue
    return char.writeValue(buffer);
  }

  /**
   * Enqueue a write operation.
   * @param {BluetoothRemoteGATTCharacteristic} char
   * @param {ArrayBuffer} buffer
   * @param {{ timeout?: number, label?: string, mode?: 'auto'|'response'|'no-response' }} opts
   * @returns {Promise<void>}
   */
  function enqueueWrite(char, buffer, opts) {
    const {
      timeout = Config.timeouts.bleWrite,
      label = "write",
      mode = "auto",
    } = opts || {};

    return _enqueue(() => _doWrite(char, buffer, mode), timeout, label);
  }

  /**
   * Enqueue a read operation.
   * @param {BluetoothRemoteGATTCharacteristic} char
   * @param {{ timeout?: number, label?: string }} opts
   * @returns {Promise<DataView>}
   */
  function enqueueRead(char, opts) {
    const { timeout = Config.timeouts.bleRead, label = "read" } = opts || {};
    return _enqueue(() => char.readValue(), timeout, label);
  }

  /**
   * Enqueue a startNotifications / stopNotifications operation.
   * @param {BluetoothRemoteGATTCharacteristic} char
   * @param {{ timeout?: number, label?: string, start?: boolean }} opts
   * @returns {Promise<void>}
   */
  function enqueueNotify(char, opts) {
    const {
      timeout = Config.timeouts.bleNotificationStart,
      label = "notify",
      start = true,
    } = opts || {};
    return _enqueue(
      () => (start ? char.startNotifications() : char.stopNotifications()),
      timeout,
      label,
    );
  }

  /**
   * Cancel all pending operations and reset the queue.
   * @param {{ reason?: string, error?: Error }} opts
   */
  function clear(opts) {
    const { reason = "clear", error = new DOMException(`BLE queue cleared: ${reason}`, "AbortError") } = opts || {};
    log.info(`Queue cleared: ${reason} (pending=${pending.size})`);
    for (const cancel of pending) cancel(error);
    tail = Promise.resolve();
  }

  /**
   * Number of operations waiting or in-flight.
   * @returns {number}
   */
  function size() {
    return pending.size;
  }

  return Object.freeze({
    enqueueWrite,
    enqueueRead,
    enqueueNotify,
    clear,
    size,
  });
})();
