// Ported from mobile_app/test/main_board_status_test.dart, plus packet checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Op, PuttResult, packet, parseStatus, trackerResult } from '../public/js/protocol.js';

const parse = (flags, rest = Array(14).fill(0)) => parseStatus([1, flags, ...rest]);

test('decodes mute and the latest putt result from the flags', () => {
  assert.equal(parse(0x00).muted, false);
  assert.equal(parse(0x00).lastResult, null);
  assert.equal(parse(0x20).muted, true);
  assert.equal(parse(0x40).lastResult, PuttResult.made);
  assert.equal(parse(0x80).lastResult, PuttResult.missed);
  assert.equal(parse(0xc0).lastResult, null);
});

test('new flags do not disturb the existing ones', () => {
  const status = parse(0x40 | 0x20 | 0x08);
  assert.equal(status.actuatorsLocked, true);
  assert.equal(status.sensorConnected, false);
  assert.equal(status.stats, null);
});

test('reads EEPROM totals (LE32) only when flag bit 4 is set', () => {
  const bytes = [0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 3, 0, 0, 0];
  assert.equal(parse(0x00, bytes).stats, null);
  const stats = parse(0x10, bytes).stats;
  assert.deepEqual(stats, { makes: 7, misses: 3, putts: 10, makePercent: 70 });
  assert.equal(parse(0x10, Array(14).fill(0)).stats.makePercent, null);
  const big = parse(0x10, [0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]).stats;
  assert.equal(big.makes, 0xffffffff);
});

test('8-byte status from older firmware parses without stats; others are rejected', () => {
  const old = parseStatus([1, 0x13, 0, 0, 0, 0, 0, 0]);
  assert.equal(old.sensorConnected, true);
  assert.equal(old.sensorReady, true);
  assert.equal(old.stats, null);
  assert.equal(parseStatus([2, 0, 0, 0, 0, 0, 0, 0]), null);
  assert.equal(parseStatus([1, 0, 0]), null);
});

test('command packets are [version, opcode, argument]', () => {
  assert.deepEqual([...packet(Op.startExtend, 2)], [1, 1, 2]);
  assert.deepEqual([...packet(Op.setMute, 1)], [1, 8, 1]);
  assert.deepEqual([...packet(Op.puttEnded)], [1, 7, 0]);
});

test('tracker result names', () => {
  assert.equal(trackerResult(PuttResult.made), 'made');
  assert.equal(trackerResult(PuttResult.missed), 'miss');
  assert.equal(trackerResult(null), 'unknown');
});
