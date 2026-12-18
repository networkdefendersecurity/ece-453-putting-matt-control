// Open-loop estimate of how far each actuator is extended.
//
// Nothing on the green measures position: the main board only starts, stops
// and brakes the actuators. The site estimates each one from how long it has
// been driven, using the timings below. Retracting all the way (see
// homingPresses) is the only way to get back to a known position.
//
// Times passed to GreenEstimate are milliseconds (Date.now()).

const strokeInches = 2.0;
const fullDutyStrokeSeconds = 5.0;
const dutyPercent = 80;

/** Actuator timings. Edit these after timing a full stroke on the real green. */
export const ActuatorTiming = Object.freeze({
  /** Full stroke, in inches (the simulator's 0-2 in range). */
  strokeInches,
  /** Full retraction to full extension with no PWM (100% duty), in seconds. */
  fullDutyStrokeSeconds,
  /** Main-board PWM duty (ACTUATOR_DEFAULT_DUTY in task_actuator_control.h). */
  dutyPercent,
  /**
   * Full stroke at dutyPercent, assuming speed scales with duty:
   * 5 s * 100 / 80 = 6.25 s. Replace with measured times if they differ;
   * extending lifts the green, so the two directions may not match.
   */
  extendStrokeSeconds: (fullDutyStrokeSeconds * 100) / dutyPercent,
  retractStrokeSeconds: (fullDutyStrokeSeconds * 100) / dutyPercent,
  /** The board ramps duty up over this time at the start of every move, losing half of it. */
  rampSeconds: 0.3,
  /** The board stops any move after this long: 5.5 s * 100 / 80 = 6.875 s. */
  boardLimitSeconds: (5.5 * 100) / dutyPercent,
  /** Extra retraction time when homing, for actuators slower than the estimate. */
  homingBuffer: 0.25,
  /** Homing presses end this long before the board's own limit. */
  homingPressMargin: 0.25,
  /** Pause after each homing press, in milliseconds, so only one motor ever runs. */
  homingPauseMs: 600,
});

export const ACTUATORS = Object.freeze(['A1', 'A2', 'A3']);

/**
 * Seconds of full-speed travel in a press held for `held` seconds: the board
 * stops it at its limit, and the soft-start ramp loses half its length.
 */
export function effectiveDriveSeconds(held) {
  const ramp = ActuatorTiming.rampSeconds;
  const t = Math.min(Math.max(held, 0), ActuatorTiming.boardLimitSeconds);
  return t < ramp ? (t * t) / (2 * ramp) : t - ramp / 2;
}

/**
 * How long to hold retract, press by press (in seconds), to bring a fully
 * extended actuator to its end stop with homingBuffer to spare. No press
 * reaches the board's limit, so each is ended by the site.
 */
export function homingPresses() {
  const maxPress = ActuatorTiming.boardLimitSeconds - ActuatorTiming.homingPressMargin;
  let needed = ActuatorTiming.retractStrokeSeconds * (1 + ActuatorTiming.homingBuffer);
  const presses = [];
  while (needed > 1e-6) {
    // At least one ramp long, so a short last press still moves.
    const press = Math.min(Math.max(needed + ActuatorTiming.rampSeconds / 2, ActuatorTiming.rampSeconds), maxPress);
    presses.push(press);
    needed -= effectiveDriveSeconds(press);
  }
  return presses;
}

/** Estimated extension of A1-A3, in inches from fully retracted. */
export class GreenEstimate {
  #inches;
  #known;
  #moves = new Map();
  #lastMove = new Map();
  #nextId = 0;

  constructor({ inches = {}, known = [] } = {}) {
    this.#inches = Object.fromEntries(ACTUATORS.map((a) => [a, inches[a] ?? 0]));
    this.#known = new Set(known);
  }

  /** False until the actuator has been homed. A guess is still kept. */
  isKnown(actuator) { return this.#known.has(actuator); }
  get allKnown() { return ACTUATORS.every((a) => this.#known.has(a)); }
  get isMoving() { return this.#moves.size > 0; }

  /** The settled estimate, ignoring any move in progress. */
  settled(actuator) { return this.#inches[actuator]; }

  /** The estimate at `now`, including a move in progress. */
  at(actuator, now) {
    const move = this.#moves.get(actuator);
    return move ? this.#apply(move, now) : this.#inches[actuator];
  }

  /** A move began at `now`. Returns its id, for discard(). */
  start(actuator, direction, now) {
    const existing = this.#moves.get(actuator);
    if (existing) return existing.id;
    const move = { id: this.#nextId++, direction, start: now, before: this.#inches[actuator] };
    this.#moves.set(actuator, move);
    this.#lastMove.set(actuator, move);
    return move.id;
  }

  /** The move ended at `now`. Does nothing if none was in progress. */
  stop(actuator, now) {
    const move = this.#moves.get(actuator);
    if (!move) return;
    this.#moves.delete(actuator);
    this.#inches[actuator] = this.#apply(move, now);
  }

  /** Move `id` never happened (its start was not delivered): forget it. */
  discard(actuator, id) {
    const last = this.#lastMove.get(actuator);
    if (!last || last.id !== id) return;
    this.#moves.delete(actuator);
    this.#inches[actuator] = last.before;
  }

  /** The actuator was retracted to its end stop. */
  setHomed(actuator) {
    this.#moves.delete(actuator);
    this.#inches[actuator] = 0;
    this.#known.add(actuator);
  }

  /** A homing was cut short: keep the guess, but it can no longer be trusted. */
  setUnknown(actuator) { this.#known.delete(actuator); }

  #apply(move, now) {
    const held = (now - move.start) / 1000;
    const extend = move.direction === 'extend';
    const strokeSeconds = extend ? ActuatorTiming.extendStrokeSeconds : ActuatorTiming.retractStrokeSeconds;
    const inches = (effectiveDriveSeconds(held) / strokeSeconds) * ActuatorTiming.strokeInches;
    const value = move.before + (extend ? inches : -inches);
    return Math.min(Math.max(value, 0), ActuatorTiming.strokeInches);
  }
}

/** The green page's actuator order: A (left), B (upper right), C (lower right). */
export const PAGE_ORDER = Object.freeze(['A3', 'A2', 'A1']);

/** What the green page shows: one estimate per actuator. */
export function snapshotOf(estimate, now) {
  return {
    inches: Object.fromEntries(ACTUATORS.map((a) => [a, estimate.at(a, now)])),
    known: ACTUATORS.filter((a) => estimate.isKnown(a)),
  };
}

export function snapshotsEqual(a, b) {
  return !!a && !!b && ACTUATORS.every(
    (x) => a.inches[x] === b.inches[x] && a.known.includes(x) === b.known.includes(x),
  );
}

/** JSON for the green page's setGreen(): heights and whether each is known. */
export function snapshotJson(snapshot) {
  const h = PAGE_ORDER.map((a) => (snapshot.inches[a] ?? 0).toFixed(4)).join(',');
  const known = PAGE_ORDER.map((a) => snapshot.known.includes(a)).join(',');
  return `{"h":[${h}],"known":[${known}]}`;
}
