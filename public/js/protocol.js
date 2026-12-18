// Main-board phone GATT contract (see README.md, "Phone BLE contract").
// Pure functions only, so they can be unit tested in Node.

export const SERVICE_UUID = '55e75452-e2e1-498a-b8c8-314b46610002';
export const STATUS_CHARACTERISTIC_UUID = '55e75452-e2e1-498a-b8c8-314b46610003';
export const COMMAND_CHARACTERISTIC_UUID = '55e75452-e2e1-498a-b8c8-314b46610004';
export const BOARD_NAME = 'ECE453 Main';

export const PROTOCOL_VERSION = 1;
export const Op = Object.freeze({
  startExtend: 1,
  startRetract: 2,
  stop: 3,
  resetGame: 4,
  puttMissed: 5,
  resetStats: 6,
  puttEnded: 7,
  setMute: 8,
});
export const ACTUATOR_IDS = Object.freeze({ A1: 1, A2: 2, A3: 3 });

export const GameState = Object.freeze({
  unknown: 'unknown',
  waitingToStart: 'waitingToStart',
  inProgress: 'inProgress',
});

/** How the main board scored a putt. */
export const PuttResult = Object.freeze({ made: 'made', missed: 'missed' });

/** A 3-byte command packet: [version, opcode, argument]. */
export function packet(opcode, argument = 0) {
  return new Uint8Array([PROTOCOL_VERSION, opcode, argument]);
}

function u32(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

/**
 * Bytes: version, flags, motion sequence LE16, motion count LE32, then makes
 * LE32 and misses LE32 (16 bytes). Older firmware sends only the first 8,
 * which still parses without stats. Returns null for anything else.
 *
 * @param {ArrayLike<number>} value
 */
export function parseStatus(value) {
  const bytes = Array.from(value);
  if ((bytes.length !== 8 && bytes.length !== 16) || bytes[0] !== 1) return null;
  const flags = bytes[1];
  const hasStats = bytes.length === 16 && (flags & 0x10) !== 0;
  let stats = null;
  if (hasStats) {
    const makes = u32(bytes, 8);
    const misses = u32(bytes, 12);
    const putts = makes + misses;
    stats = {
      makes,
      misses,
      putts,
      // Whole-number make percentage, or null before the first putt.
      makePercent: putts === 0 ? null : Math.round((makes * 100) / putts),
    };
  }
  const resultBits = flags >> 6;
  return {
    sensorConnected: (flags & 0x01) !== 0,
    sensorReady: (flags & 0x02) !== 0,
    dispensePending: (flags & 0x04) !== 0,
    actuatorsLocked: (flags & 0x08) !== 0,
    muted: (flags & 0x20) !== 0,
    // Result of the latest putt; null while it is unscored or if it was reset.
    lastResult: resultBits === 1 ? PuttResult.made : resultBits === 2 ? PuttResult.missed : null,
    // Null until the board has loaded its totals, or on older firmware.
    stats,
  };
}

/** The name tracker/index.html uses for a result in boardResult(). */
export function trackerResult(result) {
  return result === PuttResult.made ? 'made' : result === PuttResult.missed ? 'miss' : 'unknown';
}
