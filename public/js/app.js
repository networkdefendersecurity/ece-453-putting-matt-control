// Green Control: the web version of the Flutter app's GreenControlShell.
//
// Control: simulated green + hold-to-move actuators, MISS / RESET / FLATTEN.
// Stats: board status and EEPROM putt totals.
// Replay Putt: the camera tracker (tracker/index.html), which reports when a
// putt ends so the main board can score it.

import {
  ActuatorBleService,
  BluetoothUnavailableError,
  StateError,
  bluetoothUnsupportedReason,
} from './ble.js';
import { GameState, PuttResult, trackerResult } from './protocol.js';
import {
  ACTUATORS,
  ActuatorTiming,
  GreenEstimate,
  homingPresses,
  snapshotJson,
  snapshotOf,
  snapshotsEqual,
} from './green-estimate.js';
import { ICONS } from './icons.js';

const $ = (s) => document.querySelector(s);

function icon(name, size = 24) {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
}

// ---------------------------------------------------------------- state

const ble = new ActuatorBleService();
const state = {
  page: 0,
  isConnected: false,
  isScanning: false,
  gameState: GameState.unknown,
  boardStatus: null,
  /** 'extend' | 'retract' | null for each actuator. */
  motion: { A1: null, A2: null, A3: null },
  /** Flatten: the actuator being retracted, and which press of how many. */
  homingActuator: null,
  homingProgress: '',
  homingAbort: false,
  homingWait: null,
  askedToFlatten: false,
};
const moveIds = {};

// ---------------------------------------------------------------- estimate

const INCHES_KEY = 'green.inches';
const KNOWN_KEY = 'green.known';

function loadEstimate() {
  try {
    const inches = JSON.parse(localStorage.getItem(INCHES_KEY) || 'null');
    const known = JSON.parse(localStorage.getItem(KNOWN_KEY) || '[]');
    if (!Array.isArray(inches)) return new GreenEstimate();
    return new GreenEstimate({
      inches: Object.fromEntries(ACTUATORS.map((a, i) => [a, Number.parseFloat(inches[i]) || 0])),
      known: known.filter((a) => ACTUATORS.includes(a)),
    });
  } catch (error) {
    console.warn('Could not load the green estimate:', error);
    return new GreenEstimate();
  }
}

let estimate = loadEstimate();
let greenSnapshot = snapshotOf(estimate, Date.now());
let greenTicker = null;

function setGreenSnapshot(snapshot) {
  if (snapshotsEqual(snapshot, greenSnapshot)) return;
  greenSnapshot = snapshot;
  pushGreen();
  renderRows();
}

/** Shows and saves the estimate after a move starts, stops or is homed. */
function settle() {
  setGreenSnapshot(snapshotOf(estimate, Date.now()));
  if (estimate.isMoving) {
    greenTicker ??= setInterval(() => {
      setGreenSnapshot(snapshotOf(estimate, Date.now()));
      if (!estimate.isMoving) {
        clearInterval(greenTicker);
        greenTicker = null;
      }
    }, 33);
    return;
  }
  try {
    localStorage.setItem(INCHES_KEY, JSON.stringify(ACTUATORS.map((a) => String(estimate.settled(a)))));
    localStorage.setItem(KNOWN_KEY, JSON.stringify(ACTUATORS.filter((a) => estimate.isKnown(a))));
  } catch (error) {
    console.warn('Could not save the green estimate:', error);
  }
}

/** The actuator stopped (or never started): clear its button and fold the move into the estimate. */
function endMotion(actuator) {
  state.motion[actuator] = null;
  estimate.stop(actuator, Date.now());
}

const movingActuators = () => ACTUATORS.filter((a) => state.motion[a] !== null);

// ---------------------------------------------------------------- BLE events

function handleBleStateChanged() {
  const previousStatus = state.boardStatus;
  const result = ble.status?.lastResult ?? null;
  if (previousStatus && previousStatus.lastResult === null && result) {
    showMessage(result === PuttResult.made ? 'Putt made!' : 'Putt missed.');
    // The tracker stops tracing as soon as a result arrives.
    sendTrackerResult(result);
  }
  const canMove = ble.canMoveActuators;
  const moving = movingActuators();
  state.isConnected = ble.isConnected;
  state.isScanning = ble.isScanning;
  state.gameState = ble.gameState;
  state.boardStatus = ble.status;
  if (!canMove) moving.forEach(endMotion);
  render();
  if (!canMove) {
    abortHoming();
    settle();
  }
  if (!canMove && ble.isConnected) {
    for (const actuator of moving) sendStopMotion(actuator);
  }
  if (!ble.isConnected) state.askedToFlatten = false;
  if (canMove && !estimate.allKnown && !state.askedToFlatten && state.homingActuator === null) {
    state.askedToFlatten = true;
    setTimeout(() => onFlattenPressed({ positionUnknown: true }), 0);
  }
}
ble.addEventListener('change', handleBleStateChanged);

// Leaving the page (switching apps, locking the phone, closing the tab) stops everything.
function stopEverything() {
  abortHoming();
  for (const actuator of ACTUATORS) stopMotion(actuator);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') stopEverything();
});
window.addEventListener('pagehide', stopEverything);

// ---------------------------------------------------------------- motion

function startMotion(actuator, direction) {
  if (!ble.canMoveActuators) {
    showMessage(!ble.isConnected
      ? 'Connect to the PSoC 6 before moving an actuator.'
      : ble.gameState === GameState.unknown
        ? 'Waiting for the PSoC 6 game state.'
        : 'Actuators are locked while a putt is in progress.');
    return;
  }
  if (state.homingActuator !== null || state.motion[actuator] !== null) return;
  state.motion[actuator] = direction;
  render();
  const id = estimate.start(actuator, direction, Date.now());
  moveIds[actuator] = id;
  settle();
  sendStartMotion(actuator, direction, id);
}

async function sendStartMotion(actuator, direction, id) {
  try {
    if (direction === 'extend') await ble.startExtend(actuator);
    else await ble.startRetract(actuator);
  } catch (error) {
    // The board never started this move, so it must not count.
    estimate.discard(actuator, id);
    if (state.motion[actuator] === direction && moveIds[actuator] === id) {
      state.motion[actuator] = null;
      render();
    }
    settle();
    showMessage(`Could not start ${actuator}: ${describe(error)}`);
  }
}

function stopMotion(actuator) {
  if (state.motion[actuator] === null || state.homingActuator === actuator) return;
  endMotion(actuator);
  render();
  settle();
  if (ble.isConnected) sendStopMotion(actuator);
}

async function sendStopMotion(actuator) {
  try {
    await ble.stop(actuator);
  } catch (error) {
    showMessage(`Could not send stop for ${actuator}: ${describe(error)}`);
  }
}

// ---------------------------------------------------------------- flatten

class FlattenStopped extends Error {}

/**
 * Retracts each actuator to its end stop, one at a time so only one motor
 * draws current, then treats it as 0 in. See homingPresses() for the timing.
 */
async function onFlattenPressed({ positionUnknown = false } = {}) {
  if (state.homingActuator !== null || !ble.canMoveActuators) return;
  const presses = homingPresses();
  const perActuator = presses.reduce((a, b) => a + b, 0) + (ActuatorTiming.homingPauseMs / 1000) * presses.length;
  const seconds = Math.round(perActuator * ACTUATORS.length);
  const unknown = ACTUATORS.filter((a) => !estimate.isKnown(a));
  const confirmed = await showDialog({
    title: positionUnknown ? 'Green position unknown' : 'Flatten the green?',
    body: `${positionUnknown
      ? `The app does not know where ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'}. `
      : ''}Flatten retracts A1, A2 and A3 all the way, one at a time, which takes about ${seconds} seconds. Keep clear of the green.`,
    cancel: positionUnknown ? 'Later' : 'Cancel',
    ok: 'Flatten',
  });
  if (!confirmed) return;
  await flatten(presses);
}

async function flatten(presses) {
  if (state.homingActuator !== null || !ble.canMoveActuators || movingActuators().length) return;
  state.homingAbort = false;
  let current = null;
  try {
    for (const actuator of ACTUATORS) {
      current = actuator;
      for (let i = 0; i < presses.length; i++) {
        if (state.homingAbort || !ble.canMoveActuators) throw new FlattenStopped();
        state.homingActuator = actuator;
        state.homingProgress = `press ${i + 1} of ${presses.length}`;
        state.motion[actuator] = 'retract';
        render();
        const id = estimate.start(actuator, 'retract', Date.now());
        settle();
        try {
          await ble.startRetract(actuator);
        } catch (error) {
          estimate.discard(actuator, id);
          throw error;
        }
        await homingDelay(presses[i] * 1000);
        const cutShort = state.homingAbort;
        endMotion(actuator);
        render();
        settle();
        if (ble.isConnected) await ble.stop(actuator);
        if (cutShort) throw new FlattenStopped();
        await homingDelay(ActuatorTiming.homingPauseMs);
      }
      estimate.setHomed(actuator);
      current = null;
      settle();
    }
    showMessage('Green flattened.');
  } catch (error) {
    if (current !== null) {
      estimate.setUnknown(current);
      if (state.motion[current] !== null) {
        endMotion(current);
        if (ble.isConnected) sendStopMotion(current);
      }
    }
    settle();
    showMessage(error instanceof FlattenStopped
      ? `Flatten stopped. ${current ?? 'The green'} position unknown.`
      : `Flatten failed: ${describe(error)}`);
  } finally {
    state.homingWait = null;
    state.homingActuator = null;
    render();
  }
}

/** Waits `ms`, or less if the flatten is stopped. */
function homingDelay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      state.homingWait = null;
      resolve();
    }
    state.homingWait = done;
  });
}

function abortHoming() {
  if (state.homingActuator === null) return;
  state.homingAbort = true;
  state.homingWait?.();
}

// ---------------------------------------------------------------- buttons

function onResetPressed() {
  abortHoming();
  if (ble.isConnected) sendGameReset();
}

async function sendGameReset() {
  try {
    for (const actuator of movingActuators()) {
      if (state.homingActuator === actuator) continue;
      endMotion(actuator);
      render();
      settle();
      await ble.stop(actuator);
    }
    await ble.resetGame();
    showMessage('Reset sent. Waiting for the PSoC 6 status update.');
  } catch (error) {
    showMessage(`Could not reset the game: ${describe(error)}`);
  }
}

async function onResetStatsPressed() {
  if (!ble.isConnected) return;
  const confirmed = await showDialog({
    title: 'Reset putt stats?',
    body: 'This clears the makes and misses saved on the main board. It cannot be undone.',
    cancel: 'Cancel',
    ok: 'Reset',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await ble.resetStats();
    showMessage('Putt stats reset.');
  } catch (error) {
    showMessage(`Could not reset the stats: ${describe(error)}`);
  }
}

async function onMissPressed() {
  if (!ble.isConnected) return;
  try {
    await ble.markMiss();
  } catch (error) {
    showMessage(error instanceof StateError
      ? `Could not record a miss: ${error.message}`
      : 'Miss not accepted. The putt may already be scored or reset.');
  }
}

async function onMutePressed() {
  const mute = !(state.boardStatus?.muted ?? false);
  try {
    await ble.setMuted(mute);
  } catch (error) {
    showMessage(`Could not ${mute ? 'mute' : 'unmute'} the speaker: ${describe(error)}`);
  }
}

async function onBluetoothPressed() {
  if (ble.isScanning) return;

  if (ble.isConnected) {
    abortHoming();
    for (const actuator of movingActuators()) {
      if (state.homingActuator === actuator) continue;
      await sendStopMotion(actuator);
      endMotion(actuator);
      render();
      settle();
    }
    try {
      await ble.disconnect();
    } catch (error) {
      showMessage(`Could not disconnect: ${describe(error)}`);
    }
    return;
  }

  try {
    // The browser shows its own device chooser in place of the app's list.
    const device = await ble.scan();
    if (!device) return;
    await ble.connect(device);
    showMessage(`Connected to ${device.name || 'PSoC 6'}.`);
  } catch (error) {
    showMessage(error instanceof BluetoothUnavailableError
      ? error.message
      : `BLE connection failed: ${describe(error)}`);
  }
}

/** The camera tracker saw the putt end; the main board's load cell decides make or miss. */
async function onPuttEnded() {
  if (!ble.isConnected) {
    showMessage('Putt ended, but the PSoC 6 is not connected.');
    return null;
  }
  try {
    const result = await ble.reportPuttEnded();
    // A make or miss is announced by handleBleStateChanged.
    if (result === null) showMessage('Putt ended without a result.');
    return result;
  } catch (error) {
    showMessage(error instanceof StateError
      ? `Putt end not scored: ${error.message}`
      : 'Putt end not accepted. Check the load cell, or use MISS or RESET.');
    return null;
  }
}

function describe(error) {
  return error?.message || String(error);
}

// ---------------------------------------------------------------- green page

const greenFrame = $('#green');
function pushGreen() {
  greenFrame.contentWindow?.postMessage(`green:${snapshotJson(greenSnapshot)}`, location.origin);
}
greenFrame.addEventListener('load', pushGreen);

// ---------------------------------------------------------------- tracker page

let trackerFrame = null;

function showTracker(show) {
  const host = $('#page-replay');
  if (show && !trackerFrame) {
    trackerFrame = document.createElement('iframe');
    trackerFrame.title = 'Putt tracker';
    trackerFrame.allow = 'camera; screen-wake-lock';
    trackerFrame.src = 'tracker/index.html';
    host.append(trackerFrame);
  } else if (!show && trackerFrame) {
    // Removing the page stops the camera, as leaving the tab does in the app.
    trackerFrame.remove();
    trackerFrame = null;
  }
}

function sendTrackerResult(result) {
  trackerFrame?.contentWindow?.postMessage(`putt-result:${trackerResult(result)}`, location.origin);
}

window.addEventListener('message', async (event) => {
  if (event.origin !== location.origin || !trackerFrame || event.source !== trackerFrame.contentWindow) return;
  if (event.data === 'putt-ended') {
    const result = await onPuttEnded();
    sendTrackerResult(result);
  }
});

// ---------------------------------------------------------------- snackbar + dialog

let snackTimer = null;
function showMessage(message) {
  const bar = $('#snackbar');
  bar.hidden = true;
  void bar.offsetWidth; // restart the slide-in animation
  bar.textContent = message;
  bar.hidden = false;
  clearTimeout(snackTimer);
  snackTimer = setTimeout(() => { bar.hidden = true; }, 4000);
}

let dialogTail = Promise.resolve();
/** Resolves true if the OK button was chosen. Dialogs queue behind each other. */
function showDialog({ title, body, cancel, ok, danger = false }) {
  const run = () => new Promise((resolve) => {
    const dialog = $('#dialog');
    $('#dialog-title').textContent = title;
    $('#dialog-body').textContent = body;
    $('#dialog-cancel').textContent = cancel;
    const okButton = $('#dialog-ok');
    okButton.textContent = ok;
    okButton.classList.toggle('danger', danger);
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    dialog.showModal();
  });
  const shown = dialogTail.then(run);
  dialogTail = shown.catch(() => {});
  return shown;
}
// Tapping the backdrop dismisses the dialog, like Flutter's barrier.
$('#dialog').addEventListener('click', (event) => {
  if (event.target === event.currentTarget) event.currentTarget.close('cancel');
});

// ---------------------------------------------------------------- building the page

for (const el of document.querySelectorAll('[data-icon]')) {
  const size = el.classList.contains('action') ? 17 : el.classList.contains('outlined') ? 18 : 24;
  el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon, size));
}

/** Each actuator, with where it sits on the green. */
const ROWS = [
  ['A1', 'Lower right'],
  ['A2', 'Upper right'],
  ['A3', 'Left'],
];
const rowEls = {};

/** A button that sends start while held and stop on release, cancel or blur. */
function holdButton(actuator, direction) {
  const extend = direction === 'extend';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `hold ${extend ? 'ext' : 'ret'}`;
  button.innerHTML = `${icon(extend ? 'north' : 'south', 15)}<span>${extend ? 'EXT' : 'RET'}</span>`;
  button.setAttribute('aria-label', `${extend ? 'Extend' : 'Retract'} ${actuator} (hold)`);
  let pointer = null;
  let key = false;
  const start = () => startMotion(actuator, direction);
  const stop = () => stopMotion(actuator);
  button.addEventListener('pointerdown', (event) => {
    if (button.disabled || pointer !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
    event.preventDefault();
    pointer = event.pointerId;
    try { button.setPointerCapture(event.pointerId); } catch { /* already released */ }
    start();
  });
  const release = (event) => {
    if (event.pointerId !== pointer) return;
    pointer = null;
    stop();
  };
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('lostpointercapture', release);
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  button.addEventListener('keydown', (event) => {
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat && !key && !button.disabled) {
      event.preventDefault();
      key = true;
      start();
    }
  });
  const keyUp = () => {
    if (!key) return;
    key = false;
    stop();
  };
  button.addEventListener('keyup', (event) => {
    if (event.key === ' ' || event.key === 'Enter') keyUp();
  });
  button.addEventListener('blur', keyUp);
  return button;
}

function buildRows() {
  const rows = $('#rows');
  for (const [actuator, place] of ROWS) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `<div class="marker">${actuator}</div>
      <div class="text"><div class="place">${place}</div><div class="detail"></div></div>`;
    const ret = holdButton(actuator, 'retract');
    const ext = holdButton(actuator, 'extend');
    row.append(ret, ext);
    rows.append(row);
    rowEls[actuator] = { marker: row.querySelector('.marker'), detail: row.querySelector('.detail'), ret, ext };
  }

  const cards = $('#actuator-cards');
  for (const actuator of ACTUATORS) {
    const card = document.createElement('div');
    card.className = 'card act-card';
    card.innerHTML = `<div class="marker">${actuator}</div><div class="name">Actuator ${actuator}</div><span class="pill">Stopped</span>`;
    cards.append(card);
    rowEls[actuator].card = { marker: card.querySelector('.marker'), pill: card.querySelector('.pill') };
  }
}

// ---------------------------------------------------------------- rendering

function renderRows() {
  const unlocked = state.isConnected && state.gameState === GameState.waitingToStart;
  const canMove = unlocked && state.homingActuator === null;
  for (const actuator of ACTUATORS) {
    const el = rowEls[actuator];
    const motion = state.motion[actuator];
    const known = greenSnapshot.known.includes(actuator);
    const homing = state.homingActuator === actuator ? state.homingProgress : null;
    el.detail.textContent = homing !== null
      ? `Flattening, ${homing}`
      : `${greenSnapshot.inches[actuator].toFixed(2)} in${known ? '' : ' · position unknown'}`;
    el.detail.classList.toggle('unknown', !known && homing === null);
    el.marker.classList.toggle('moving', motion !== null);
    el.ret.disabled = !canMove;
    el.ext.disabled = !canMove;
    el.ret.classList.toggle('active', motion === 'retract');
    el.ext.classList.toggle('active', motion === 'extend');
    el.card.marker.classList.toggle('moving', motion !== null);
    el.card.pill.textContent = motion === 'extend' ? 'Extending' : motion === 'retract' ? 'Retracting' : 'Stopped';
    el.card.pill.classList.toggle('on', motion !== null);
  }
}

let lastBt = '';
let lastMute = '';
let lastLock = '';

function render() {
  const { isConnected, isScanning, gameState, boardStatus: board } = state;
  const isHoming = state.homingActuator !== null;
  const unlocked = isConnected && gameState === GameState.waitingToStart;
  const canMove = unlocked && !isHoming;
  const canMarkMiss = isConnected && gameState === GameState.inProgress;
  const canFlatten = canMove && movingActuators().length === 0;
  const muted = board?.muted ?? false;

  // Top bar
  const mute = $('#mute');
  mute.disabled = !isConnected;
  mute.classList.toggle('muted', muted);
  const muteKey = String(muted);
  if (muteKey !== lastMute) {
    lastMute = muteKey;
    mute.innerHTML = icon(muted ? 'volume_off' : 'volume_up', 23);
    mute.title = muted ? 'Unmute speaker' : 'Mute speaker';
    mute.setAttribute('aria-label', mute.title);
  }

  const lock = $('#lock');
  const lockKey = String(unlocked);
  if (lockKey !== lastLock) {
    lastLock = lockKey;
    lock.classList.toggle('unlocked', unlocked);
    lock.innerHTML = `${icon(unlocked ? 'lock_open' : 'lock', 17)}<span>${unlocked ? 'UNLOCKED' : 'LOCKED'}</span>`;
  }

  const bt = $('#bt');
  const btKey = isScanning ? 'scan' : isConnected ? 'on' : 'off';
  if (btKey !== lastBt) {
    lastBt = btKey;
    bt.disabled = isScanning;
    bt.innerHTML = isScanning
      ? '<span class="spinner"></span>'
      : icon(isConnected ? 'bluetooth_connected' : 'bluetooth_disabled', 23);
    bt.title = isScanning ? 'Scanning for PSoC6' : isConnected ? 'Connected. Tap to disconnect.' : 'Disconnected. Tap to scan.';
    bt.setAttribute('aria-label', isScanning
      ? 'Scanning for PSoC6'
      : isConnected ? 'Bluetooth connected. Tap to disconnect.' : 'Bluetooth disconnected. Tap to scan.');
  }

  renderRows();

  // Action buttons
  $('#miss').disabled = !canMarkMiss;
  $('#reset').disabled = !isConnected;
  const flattenButton = $('#flatten');
  flattenButton.disabled = !canFlatten;
  flattenButton.querySelector('span').textContent = isHoming ? 'FLATTENING' : 'FLATTEN';

  // Stats page
  $('#conn-icon').classList.toggle('on', isConnected);
  const pill = $('#conn-pill');
  pill.textContent = isConnected ? 'Connected' : 'Disconnected';
  pill.classList.toggle('on', isConnected);
  $('#board-sub').textContent = board
    ? 'Status updates from the PSoC 6 main board.'
    : 'Connect to ECE453 Main to read the current board status.';
  $('#st-sensor').textContent = !board ? '—' : board.sensorReady ? 'Ready' : board.sensorConnected ? 'Link' : 'Off';
  const stats = board?.stats;
  $('#st-putts').textContent = stats ? String(stats.putts) : '—';
  $('#st-makes').textContent = stats ? String(stats.makes) : '—';
  $('#st-misses').textContent = stats ? String(stats.misses) : '—';
  $('#st-pct').textContent = stats?.makePercent == null ? '—' : `${stats.makePercent}%`;
  const dispense = $('#st-dispense');
  dispense.hidden = !board;
  dispense.textContent = board?.dispensePending ? 'Ball dispense pending' : 'No ball dispense pending';
  $('#reset-stats').disabled = !(isConnected && stats);
}

function selectPage(index) {
  state.page = index;
  document.body.classList.toggle('on-control', index === 0);
  ['#page-control', '#page-stats', '#page-replay'].forEach((id, i) => { $(id).hidden = i !== index; });
  for (const dest of document.querySelectorAll('.dest')) {
    if (Number(dest.dataset.page) === index) dest.setAttribute('aria-current', 'page');
    else dest.removeAttribute('aria-current');
  }
  showTracker(index === 2);
}

// ---------------------------------------------------------------- wiring

buildRows();
$('#mute').addEventListener('click', onMutePressed);
$('#bt').addEventListener('click', onBluetoothPressed);
$('#miss').addEventListener('click', onMissPressed);
$('#reset').addEventListener('click', onResetPressed);
$('#flatten').addEventListener('click', () => onFlattenPressed());
$('#reset-stats').addEventListener('click', onResetStatsPressed);
for (const dest of document.querySelectorAll('.dest')) {
  dest.addEventListener('click', () => selectPage(Number(dest.dataset.page)));
}

const unsupported = bluetoothUnsupportedReason();
if (unsupported) {
  const note = $('#ble-note');
  note.textContent = unsupported;
  note.hidden = false;
}

render();
pushGreen();
