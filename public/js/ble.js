// Web Bluetooth port of the app's ActuatorBleService: finds the main board,
// polls Status, and sends Command writes with response.
//
// Web Bluetooth allows one GATT operation at a time per device, so every read
// and write goes through one queue, in the order it was asked for.

import {
  ACTUATOR_IDS,
  BOARD_NAME,
  COMMAND_CHARACTERISTIC_UUID,
  GameState,
  Op,
  SERVICE_UUID,
  STATUS_CHARACTERISTIC_UUID,
  packet,
  parseStatus,
} from './protocol.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class StateError extends Error {}

/** This browser or page cannot use Bluetooth at all. */
export class BluetoothUnavailableError extends StateError {}

/** True when this browser can talk to BLE devices at all. */
export function bluetoothSupported() {
  return typeof navigator !== 'undefined' && !!navigator.bluetooth && window.isSecureContext;
}

/** A user-facing reason why BLE will not work here, or null if it should. */
export function bluetoothUnsupportedReason() {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return 'Bluetooth needs a secure (https://) page.';
  }
  if (!navigator.bluetooth) {
    const iOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return iOS
      ? 'Safari on iPhone does not support Web Bluetooth. Open this site in the Bluefy browser, or use Chrome on Android or a computer.'
      : 'This browser does not support Web Bluetooth. Use Chrome or Edge on Android, Windows, macOS, ChromeOS or Linux.';
  }
  return null;
}

export class ActuatorBleService extends EventTarget {
  #device = null;
  #status = null; // characteristic
  #command = null; // characteristic
  #statusPoll = null;
  #tick = 0;
  #gattTail = Promise.resolve();
  #isScanning = false;
  #isConnected = false;
  #isPolling = false;
  #boardStatus = null;
  /** When a new lastResult was first seen on this connection (ms). */
  #resultSeenAt = null;
  #onDisconnected = () => this.#handleDisconnected();

  get isScanning() { return this.#isScanning; }
  get isConnected() { return this.#isConnected; }
  /** The latest parsed Status packet, or null. */
  get status() { return this.#boardStatus; }
  get deviceName() { return this.#device?.name || 'PSoC 6'; }

  get gameState() {
    const current = this.#boardStatus;
    if (!this.#isConnected || !current) return GameState.unknown;
    return current.actuatorsLocked ? GameState.inProgress : GameState.waitingToStart;
  }

  get canMoveActuators() {
    return this.#isConnected && this.gameState === GameState.waitingToStart;
  }

  #notify() {
    this.dispatchEvent(new Event('change'));
  }

  /**
   * Opens the browser's device chooser, filtered to the main board's service.
   * Must be called straight from a user gesture (a click). Resolves with the
   * chosen device, or null if the chooser was cancelled.
   */
  async scan() {
    if (this.#isScanning) return null;
    const reason = bluetoothUnsupportedReason();
    if (reason) throw new BluetoothUnavailableError(reason);
    this.#isScanning = true;
    this.#notify();
    try {
      return await navigator.bluetooth.requestDevice({
        filters: [{ services: [SERVICE_UUID] }, { name: BOARD_NAME }],
        optionalServices: [SERVICE_UUID],
      });
    } catch (error) {
      // The user closed the chooser, or nothing was advertising.
      if (error?.name === 'NotFoundError') return null;
      throw error;
    } finally {
      this.#isScanning = false;
      this.#notify();
    }
  }

  async connect(device) {
    await this.disconnect();
    this.#device = device;
    device.addEventListener('gattserverdisconnected', this.#onDisconnected);
    try {
      const server = await withTimeout(device.gatt.connect(), 15000, 'Connection timed out.');
      const service = await server.getPrimaryService(SERVICE_UUID);
      const characteristics = await service.getCharacteristics();
      let status = null;
      let command = null;
      for (const c of characteristics) {
        const uuid = c.uuid.toLowerCase();
        if (uuid === STATUS_CHARACTERISTIC_UUID && c.properties.read) status = c;
        else if (uuid === COMMAND_CHARACTERISTIC_UUID && c.properties.write) command = c;
      }
      if (!status) {
        throw new StateError('The main-board status characteristic was not found or is not readable.');
      }
      if (!command) {
        throw new StateError('The main-board command characteristic was not found or is not writable.');
      }
      this.#status = status;
      this.#command = command;
      this.#isConnected = true;
      this.#tick = 0;
      await this.#readStatus();
      this.#statusPoll = setInterval(() => this.#pollStatus(++this.#tick), 250);
      this.#notify();
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }

  startExtend(actuator) { return this.#sendActuatorCommand(Op.startExtend, actuator); }
  startRetract(actuator) { return this.#sendActuatorCommand(Op.startRetract, actuator); }
  stop(actuator) { return this.#sendActuatorCommand(Op.stop, actuator); }
  resetGame() { return this.#sendPacket(packet(Op.resetGame, 0)); }

  /**
   * Scores a miss from the MISS button, whatever the load cell says. The board
   * rejects the write unless a putt is in play and not yet scored.
   */
  async markMiss() {
    // The polled state can be a second old, so check again before giving up.
    if (this.gameState !== GameState.inProgress) await this.#readStatus();
    if (this.gameState !== GameState.inProgress) throw new StateError('No putt is in progress.');
    await this.#sendPacket(packet(Op.puttMissed, 0));
    // Pick up the new totals now instead of on the next one-second poll.
    await this.#readStatus();
  }

  /**
   * Tells the main board that the camera saw the putt end, then waits for the
   * load cell's verdict. Resolves to 'made', 'missed', or null if the putt was
   * reset or no result came.
   */
  async reportPuttEnded() {
    await this.#readStatus();
    // The board scores a make as soon as the ball is in the cup, so the result
    // is usually already in.
    if (this.#justScored) return this.#boardStatus?.lastResult ?? null;
    if (this.gameState !== GameState.inProgress) throw new StateError('No putt is in progress.');
    try {
      await this.#sendPacket(packet(Op.puttEnded, 0));
    } catch (error) {
      await this.#readStatus();
      if (this.#justScored) return this.#boardStatus?.lastResult ?? null;
      throw error;
    }
    const deadline = Date.now() + 6000;
    while (this.#isConnected && Date.now() < deadline) {
      await sleep(100);
      await this.#readStatus();
      const result = this.#boardStatus?.lastResult;
      if (result) return result;
      if (this.gameState !== GameState.inProgress) return null;
    }
    return null;
  }

  get #justScored() {
    const seenAt = this.#resultSeenAt;
    return !!this.#boardStatus?.lastResult && seenAt !== null && Date.now() - seenAt < 6000;
  }

  /** Mutes or unmutes the main board's speaker. The board forgets this on reset. */
  async setMuted(muted) {
    await this.#sendPacket(packet(Op.setMute, muted ? 1 : 0));
    await this.#readStatus();
  }

  /** Zeroes the make/miss totals in the main board's EEPROM. */
  async resetStats() {
    await this.#sendPacket(packet(Op.resetStats, 0));
    // The board clears the EEPROM on its own task, so give the write a moment
    // before reading the totals back.
    await sleep(200);
    await this.#readStatus();
  }

  #sendActuatorCommand(opcode, actuator) {
    const actuatorId = ACTUATOR_IDS[actuator];
    if (!actuatorId) return Promise.reject(new RangeError(`Unknown actuator ${actuator}`));
    if ((opcode === Op.startExtend || opcode === Op.startRetract) && !this.canMoveActuators) {
      return Promise.reject(new StateError('Actuators are locked by the game state.'));
    }
    return this.#sendPacket(packet(opcode, actuatorId));
  }

  #sendPacket(bytes) {
    const characteristic = this.#command;
    if (!this.#isConnected || !characteristic) {
      return Promise.reject(new StateError('Connect to the PSoC 6 first.'));
    }
    return this.#gatt(() =>
      characteristic.writeValueWithResponse
        ? characteristic.writeValueWithResponse(bytes)
        : characteristic.writeValue(bytes),
    );
  }

  /** Runs one GATT operation after every earlier one has finished. */
  #gatt(operation) {
    const next = this.#gattTail.then(operation, operation);
    this.#gattTail = next.catch(() => {});
    return next;
  }

  /** Polls four times a second during a putt, once a second otherwise. */
  async #pollStatus(tick) {
    if (this.#isPolling) return;
    if (this.gameState !== GameState.inProgress && tick % 4 !== 0) return;
    this.#isPolling = true;
    try {
      await this.#readStatus();
    } finally {
      this.#isPolling = false;
    }
  }

  async #readStatus() {
    const characteristic = this.#status;
    if (!this.#isConnected || !characteristic) return;
    try {
      const view = await this.#gatt(() => characteristic.readValue());
      if (!this.#isConnected || characteristic !== this.#status) return;
      const parsed = parseStatus(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      if (!parsed) throw new StateError('Unexpected PSoC 6 status packet (expected 8 or 16 bytes, v1).');
      const previous = this.#boardStatus;
      if (parsed.lastResult === null) {
        this.#resultSeenAt = null;
      } else if (previous && previous.lastResult === null) {
        this.#resultSeenAt = Date.now();
      }
      this.#boardStatus = parsed;
      this.#notify();
    } catch (error) {
      console.debug('Could not read PSoC 6 status:', error);
    }
  }

  #clear() {
    clearInterval(this.#statusPoll);
    this.#statusPoll = null;
    this.#status = null;
    this.#command = null;
    this.#isConnected = false;
    this.#boardStatus = null;
    this.#gattTail = Promise.resolve();
  }

  #handleDisconnected() {
    const device = this.#device;
    if (!device) return;
    device.removeEventListener('gattserverdisconnected', this.#onDisconnected);
    this.#device = null;
    this.#clear();
    this.#notify();
  }

  async disconnect() {
    const device = this.#device;
    this.#device = null;
    this.#clear();
    if (device) device.removeEventListener('gattserverdisconnected', this.#onDisconnected);
    this.#notify();
    if (device?.gatt?.connected) device.gatt.disconnect();
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new StateError(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
