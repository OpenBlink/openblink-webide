/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Config } from "../config.js";
import { Logger } from "../logger.js";
import { BLEProtocol } from "../ble-protocol.js";
import { BLEState, isBLETransitionValid } from "./ble-states.js";
import { BLECommandQueue } from "./ble-command-queue.js";
import { BLEConnection } from "./ble-connection.js";
import { BLETransfer } from "./ble-transfer.js";

/**
 * BLEStateMachine - Facade managing BLE connection state and lifecycle.
 *
 * Delegates connection logic to BLEConnection, write serialization to
 * BLECommandQueue, and transfer loops to BLETransfer.
 * Retains: state + transitions, heartbeat, GATT-poll, reconnect scheduling.
 *
 * Public API (signatures unchanged):
 *   init(bus) / getState() / isConnected() / canTransfer() / getNegotiatedMTU()
 *   connect() / disconnect() / sendReset() / sendReload() / startTransfer() / cleanup()
 */
export const BLEStateMachine = (function () {
  const log = Logger.scope("BLEStateMachine");

  // ── State ───────────────────────────────────────────────────────────────
  let state = BLEState.DISCONNECTED;
  let previousState = null;
  let eventBus = null;

  // ── BLE resources ───────────────────────────────────────────────────────
  let connectedDevice = null;
  let reconnectingDeviceId = null;
  let programCharacteristic = null;
  let negotiatedMtuCharacteristic = null;
  let consoleCharacteristic = null;
  let negotiatedMTU = Config.ble.defaultMTU;

  // ── Reconnect ───────────────────────────────────────────────────────────
  let reconnectAttempts = 0;
  let reconnectHandle = null;
  let connectAbortController = null;
  let transferAbortController = null;
  let connectionGeneration = 0;
  let transferGeneration = 0;

  // ── Heartbeat ───────────────────────────────────────────────────────────
  let heartbeatTimer = null;
  let heartbeatInFlight = false;

  // ── GATT poller ─────────────────────────────────────────────────────────
  let pollTimer = null;

  // ── Helpers ─────────────────────────────────────────────────────────────

  function _emit(event, payload) {
    if (eventBus) eventBus.emit(event, payload);
  }

  function transition(newState, payload) {
    if (state === newState) return;
    if (!isBLETransitionValid(state, newState)) {
      log.error(`Invalid transition: ${state} -> ${newState}`);
      return;
    }
    previousState = state;
    state = newState;
    log.info(`State: ${previousState} -> ${newState}`);
    _emit("BLE:STATE_CHANGED", { from: previousState, to: newState, payload });
  }

  // ── Heartbeat ────────────────────────────────────────────────────────────

  async function sendHeartbeat() {
    if (heartbeatInFlight || !negotiatedMtuCharacteristic || state !== BLEState.CONNECTED) return;
    const generation = connectionGeneration;
    heartbeatInFlight = true;
    try {
      await BLECommandQueue.enqueueRead(negotiatedMtuCharacteristic, {
        label: "heartbeat",
        timeout: Config.timeouts.bleRead,
      });
    } catch (err) {
      if (generation !== connectionGeneration) return;
      if (
        err.name === "TimeoutError" ||
        err.message.includes("disconnected") ||
        err.message.includes("GATT Server is disconnected") ||
        err.name === "NotSupportedError" ||
        err.name === "NetworkError"
      ) {
        log.warn(
          "Heartbeat detected GATT error, triggering disconnect handler:",
          err.message,
        );
        if (connectedDevice && connectedDevice.gatt) {
          handleDisconnect({ target: connectedDevice });
        }
      } else {
        log.warn("Heartbeat failed:", err.message);
      }
    } finally {
      if (generation === connectionGeneration) heartbeatInFlight = false;
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(
      sendHeartbeat,
      Config.timeouts.bleHeartbeatInterval,
    );
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  // ── GATT state poller ────────────────────────────────────────────────────

  function startPoller() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (
        (state === BLEState.CONNECTED || state === BLEState.TRANSFERRING) &&
        connectedDevice &&
        connectedDevice.gatt &&
        !connectedDevice.gatt.connected
      ) {
        log.warn(
          "Poller detected GATT disconnected; triggering handleDisconnect",
        );
        handleDisconnect({ target: connectedDevice });
      }
    }, Config.timeouts.bleStatePollInterval);
  }

  function stopPoller() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ── Resource cleanup ─────────────────────────────────────────────────────

  function cleanupResources(reason) {
    connectionGeneration++;
    transferGeneration++;
    stopHeartbeat();
    stopPoller();
    heartbeatInFlight = false;
    BLECommandQueue.clear({ reason });

    if (reconnectHandle) {
      reconnectHandle.cancel();
      reconnectHandle = null;
    }

    if (connectedDevice) {
      connectedDevice.removeEventListener(
        "gattserverdisconnected",
        handleDisconnect,
      );
    }

    if (connectAbortController) {
      connectAbortController.abort();
      connectAbortController = null;
    }

    if (transferAbortController) {
      transferAbortController.abort();
      transferAbortController = null;
    }

    reconnectAttempts = 0;
    connectedDevice = null;
    reconnectingDeviceId = null;
    programCharacteristic = null;
    negotiatedMtuCharacteristic = null;
    consoleCharacteristic = null;
    negotiatedMTU = Config.ble.defaultMTU;
  }

  // ── Disconnect handler ───────────────────────────────────────────────────

  function handleDisconnect(event) {
    const device = event.target;
    if (device !== connectedDevice ||
        (state !== BLEState.CONNECTED && state !== BLEState.TRANSFERRING)) return;

    const consoleChar = consoleCharacteristic;
    cleanupResources("connection lost");
    BLEConnection.tearDown(device, consoleChar);
    reconnectingDeviceId = device.id;
    connectAbortController = new AbortController();
    _tryReconnect(device, "max_reconnects");
  }

  /**
   * Attempt (or give up on) reconnection to a device.
   * Increments the attempt counter, transitions to RECONNECTING and schedules
   * the next attempt; when the attempt budget is exhausted, cleans up and
   * transitions to DISCONNECTED with the given reason.
   * @param {BluetoothDevice} device
   * @param {string} failReason - Reason reported when attempts are exhausted
   */
  function _tryReconnect(device, failReason) {
    const generation = connectionGeneration;
    if (reconnectAttempts < Config.retries.bleReconnectMaxAttempts) {
      reconnectAttempts++;
      transition(BLEState.RECONNECTING, {
        attempt: reconnectAttempts,
        maxAttempts: Config.retries.bleReconnectMaxAttempts,
      });
      if (generation !== connectionGeneration) return;
      _emit("BLE:RECONNECTING", {
        attempt: reconnectAttempts,
        maxAttempts: Config.retries.bleReconnectMaxAttempts,
        delay:
          Config.timeouts.bleReconnectInitialDelay *
          Math.pow(2, reconnectAttempts - 1),
      });
      if (generation === connectionGeneration) {
        _scheduleReconnect(device, reconnectAttempts);
      }
    } else {
      cleanupResources(failReason);
      transition(BLEState.DISCONNECTED, { reason: failReason });
      _emit("BLE:DISCONNECTED", { reason: failReason });
      _emit("BLE:RECONNECT_FAILED", {
        attempts: Config.retries.bleReconnectMaxAttempts,
      });
    }
  }

  function _onConsoleMessage(message) {
    _emit("BLE:CONSOLE_MESSAGE", { message });
  }

  function _applyConnectionResult(result) {
    connectedDevice = result.device;
    reconnectingDeviceId = null;
    programCharacteristic = result.programChar;
    negotiatedMtuCharacteristic = result.mtuChar;
    consoleCharacteristic = result.consoleChar;
    negotiatedMTU = result.mtu;
  }

  function _afterConnected(deviceName) {
    connectedDevice.addEventListener(
      "gattserverdisconnected",
      handleDisconnect,
    );
    startHeartbeat();
    startPoller();
    reconnectAttempts = 0;
    const generation = connectionGeneration;
    transition(BLEState.CONNECTED, { deviceName });
    if (generation === connectionGeneration) _emit("BLE:CONNECTED", { deviceName });
  }

  function _scheduleReconnect(device, attempt) {
    if (reconnectHandle) {
      reconnectHandle.cancel();
      reconnectHandle = null;
    }
    const generation = connectionGeneration;
    const signal = connectAbortController.signal;
    reconnectHandle = BLEConnection.scheduleReconnect(
      device,
      attempt,
      signal,
      _onConsoleMessage,
      (result) => {
        if (generation !== connectionGeneration || state !== BLEState.RECONNECTING) {
          BLEConnection.tearDown(result.device, result.consoleChar);
          return;
        }
        reconnectHandle = null;
        connectAbortController = null;
        _applyConnectionResult(result);
        _afterConnected(device.name);
      },
      (_err) => {
        if (generation !== connectionGeneration) return;
        reconnectHandle = null;
        _tryReconnect(device, "reconnect_failed");
      },
    );
  }

  // ── Public API ───────────────────────────────────────────────────────────

  return {
    /**
     * Initialize with an EventBus instance.
     * @param {Object} bus
     */
    init(bus) {
      eventBus = bus;
    },

    /** @returns {string} */
    getState() {
      return state;
    },

    /** @returns {boolean} */
    isConnected() {
      return state === BLEState.CONNECTED;
    },

    /** @returns {boolean} */
    isTransferring() {
      return state === BLEState.TRANSFERRING;
    },

    /** @returns {boolean} */
    canTransfer() {
      return state === BLEState.CONNECTED;
    },

    /** @returns {number} */
    getNegotiatedMTU() {
      return negotiatedMTU;
    },

    /**
     * Return the id of the connected or reconnecting BluetoothDevice, or null.
     * Used by BLEKnownDevices.forget() to detect if the device to forget is active.
     * @returns {string|null}
     */
    getConnectedDeviceId() {
      return connectedDevice?.id ?? reconnectingDeviceId;
    },

    /**
     * Connect to a BLE device.
     * @param {{ device?: BluetoothDevice }} [opts]
     *   opts.device - If provided, skip requestDevice() and connect directly
     *                 (used by BLEKnownDevices.connectKnown()).
     */
    async connect(opts) {
      if (state !== BLEState.DISCONNECTED) return;

      const generation = ++connectionGeneration;
      connectAbortController = new AbortController();
      const signal = connectAbortController.signal;
      transition(BLEState.CONNECTING);

      try {
        signal.throwIfAborted();
        const device =
          opts && opts.device ? opts.device : await BLEProtocol.requestDevice();
        const result = await BLEConnection.establish(
          device,
          signal,
          _onConsoleMessage,
        );
        if (generation !== connectionGeneration) {
          BLEConnection.tearDown(result.device, result.consoleChar);
          return;
        }
        connectAbortController = null;
        _applyConnectionResult(result);
        _afterConnected(device.name);
      } catch (error) {
        if (generation !== connectionGeneration) return;
        cleanupResources("connect failed");
        transition(BLEState.DISCONNECTED, { error });
        _emit("BLE:CONNECT_FAILED", { error });
      }
    },

    /**
     * Disconnect from the device.
     * Waits for gattserverdisconnected event (max bleDisconnect ms).
     */
    async disconnect() {
      if (state === BLEState.DISCONNECTED || state === BLEState.DISCONNECTING)
        return;

      const device = connectedDevice;
      const consoleChar = consoleCharacteristic;
      const disconnected = device?.gatt?.connected
        ? BLEConnection.awaitDisconnect(device, Config.timeouts.bleDisconnect)
        : null;
      cleanupResources("user disconnect");
      const generation = connectionGeneration;
      transition(BLEState.DISCONNECTING);
      BLEConnection.tearDown(device, consoleChar);
      if (disconnected && await disconnected === "timeout") {
        log.warn("GATT disconnect event not received within timeout");
      }
      if (generation === connectionGeneration) {
        transition(BLEState.DISCONNECTED, { reason: "user" });
        _emit("BLE:DISCONNECTED", { reason: "user" });
      }
    },

    /**
     * Send R (reset) command.
     */
    async sendReset() {
      if (state !== BLEState.CONNECTED || !programCharacteristic) {
        throw new Error("Not connected");
      }
      const buffer = BLEProtocol.buildResetCommand();
      const generation = connectionGeneration;
      try {
        await BLECommandQueue.enqueueWrite(programCharacteristic, buffer, {
          label: "resetCmd",
          mode: "response",
        });
        if (generation === connectionGeneration) _emit("BLE:RESET_SENT", {});
      } catch (error) {
        if (generation !== connectionGeneration) return;
        if (error.name === "TimeoutError") handleDisconnect({ target: connectedDevice });
        _emit("BLE:RESET_FAILED", { error });
        // Don't throw error to prevent unhandled promise rejection in UI
        log.warn("Reset command failed:", error.message);
      }
    },

    /**
     * Send L (reload) command.
     */
    async sendReload() {
      if (state !== BLEState.CONNECTED || !programCharacteristic) {
        throw new Error("Not connected");
      }
      const buffer = BLEProtocol.buildReloadCommand();
      const generation = connectionGeneration;
      try {
        await BLECommandQueue.enqueueWrite(programCharacteristic, buffer, {
          label: "reloadCmd",
          mode: "response",
        });
        if (generation === connectionGeneration) _emit("BLE:RELOAD_SENT", {});
      } catch (error) {
        if (generation !== connectionGeneration) return;
        if (error.name === "TimeoutError") handleDisconnect({ target: connectedDevice });
        _emit("BLE:RELOAD_FAILED", { error });
        // Don't throw error to prevent unhandled promise rejection in UI
        log.warn("Reload command failed:", error.message);
      }
    },

    /**
     * Transfer firmware bytecode to the device.
     * @param {Uint8Array} bytecode
     * @param {number} slot - 1 or 2
     * @param {Function} [onProgress] - (sent, total) => void
     */
    async startTransfer(bytecode, slot, onProgress) {
      if (state !== BLEState.CONNECTED || !programCharacteristic) {
        throw new Error("Not connected");
      }

      const connection = connectionGeneration;
      const transfer = ++transferGeneration;
      transferAbortController = new AbortController();
      const signal = transferAbortController.signal;
      const isCurrent = () =>
        connection === connectionGeneration && transfer === transferGeneration;
      transition(BLEState.TRANSFERRING);
      stopHeartbeat();
      if (isCurrent()) _emit("BLE:TRANSFER_STARTED", {});

      const progressProxy = (sent, total) => {
        if (!isCurrent()) return;
        onProgress?.(sent, total);
        if (isCurrent()) _emit("BLE:TRANSFER_PROGRESS", { sent, total });
      };

      try {
        signal.throwIfAborted();
        await BLETransfer.run(
          programCharacteristic,
          bytecode,
          slot,
          negotiatedMTU,
          signal,
          progressProxy,
        );

        signal.throwIfAborted();
        if (!connectedDevice.gatt.connected) throw new Error("GATT disconnected during transfer");
        transition(BLEState.CONNECTED);
        if (isCurrent()) _emit("BLE:TRANSFER_COMPLETE", {});
      } catch (error) {
        if (!isCurrent()) throw error;
        if (
          error.name === "TimeoutError" || !connectedDevice.gatt.connected
        ) {
          handleDisconnect({ target: connectedDevice });
        } else {
          transition(BLEState.CONNECTED);
        }
        _emit("BLE:TRANSFER_FAILED", { error });
        throw error;
      } finally {
        if (isCurrent()) {
          transferAbortController = null;
          if (state === BLEState.CONNECTED) startHeartbeat();
        }
      }
    },

    /**
     * Phase 3F: Pause heartbeat and poller when page goes to background.
     * Called on visibilitychange (hidden) to reduce background GATT activity.
     */
    pauseBackgroundTimers() {
      stopHeartbeat();
      stopPoller();
      log.info("Background timers paused");
    },

    /**
     * Phase 3F: Resume heartbeat and poller when page returns to foreground.
     * Only resumes if the state machine is currently CONNECTED.
     */
    resumeBackgroundTimers() {
      if (state === BLEState.CONNECTED) {
        startHeartbeat();
        startPoller();
        log.info("Background timers resumed");
      }
    },

    /**
     * Full cleanup for page unload.
     */
    cleanup() {
      const device = connectedDevice;
      const consoleChar = consoleCharacteristic;
      cleanupResources("cleanup");
      BLEConnection.tearDown(device, consoleChar);
      if (state !== BLEState.DISCONNECTED) {
        transition(BLEState.DISCONNECTED, { reason: "cleanup" });
      }
    },
  };
})();
