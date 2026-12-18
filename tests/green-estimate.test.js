// Ported from mobile_app/test/green_estimate_test.dart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTUATORS, ActuatorTiming, GreenEstimate, effectiveDriveSeconds, homingPresses, snapshotJson,
} from '../public/js/green-estimate.js';

const close = (actual, expected, eps = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} is not within ${eps} of ${expected}`);
const t0 = Date.UTC(2026, 11, 8);
const at = (seconds) => t0 + seconds * 1000;

test('timings follow the board: 6.25 s stroke at 80%, 6.875 s limit', () => {
  close(ActuatorTiming.extendStrokeSeconds, 6.25);
  close(ActuatorTiming.boardLimitSeconds, 6.875);
});

test('the soft-start ramp loses 0.15 s; the board limit caps a press', () => {
  close(effectiveDriveSeconds(1), 0.85);
  close(effectiveDriveSeconds(0.15), 0.0375);
  close(effectiveDriveSeconds(20), 6.875 - 0.15);
});

test('homing covers the stroke plus the buffer, each press under the limit', () => {
  const seconds = homingPresses();
  assert.equal(seconds.length, 2);
  close(seconds[0], 6.625, 1e-6);
  for (const s of seconds) assert.ok(s < ActuatorTiming.boardLimitSeconds);
  close(seconds.map(effectiveDriveSeconds).reduce((a, b) => a + b), 6.25 * 1.25, 1e-6);
});

test('a hold moves the estimate by time, within 0-2 in', () => {
  const green = new GreenEstimate();
  green.start('A1', 'extend', t0);
  close(green.at('A1', at(3.125 + 0.15)), 1, 1e-6);
  green.stop('A1', at(3.125 + 0.15));
  close(green.settled('A1'), 1, 1e-6);
  green.start('A1', 'retract', at(10));
  green.stop('A1', at(19));
  assert.equal(green.settled('A1'), 0);
  green.start('A1', 'extend', at(20));
  assert.equal(green.at('A1', at(40)), 2);
});

test('a move whose start was not delivered is undone', () => {
  const green = new GreenEstimate({ inches: { A2: 0.5 } });
  const id = green.start('A2', 'extend', t0);
  green.stop('A2', at(2));
  green.discard('A2', id);
  assert.equal(green.settled('A2'), 0.5);
});

test('positions are unknown until homed', () => {
  const green = new GreenEstimate({ inches: { A3: 1.2 } });
  assert.equal(green.allKnown, false);
  for (const a of ACTUATORS) green.setHomed(a);
  assert.equal(green.allKnown, true);
  assert.equal(green.settled('A3'), 0);
  green.setUnknown('A3');
  assert.equal(green.isKnown('A3'), false);
});

test('the page gets heights in its own order: A3, A2, A1', () => {
  const json = snapshotJson({ inches: { A1: 1, A2: 0.5, A3: 0.25 }, known: ['A1'] });
  assert.equal(json, '{"h":[0.2500,0.5000,1.0000],"known":[false,false,true]}');
});
