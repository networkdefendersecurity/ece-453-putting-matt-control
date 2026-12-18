// A simulated ECE453 Main board behind a fake navigator.bluetooth, for
// browser tests. Like Chrome, it rejects a GATT operation while another is
// still running. Drive it from a test through window.__board.
(() => {
  if (window.top !== window) return;
  const SERVICE = '55e75452-e2e1-498a-b8c8-314b46610002';
  const board = {
    locked: false, muted: false, result: 0, makes: 4, misses: 1, statsLoaded: true,
    log: [], busy: false, overlaps: 0, connected: false, endTimer: null,
    startPutt() { this.locked = true; this.result = 0; },
    make() { if (this.locked) { this.makes++; this.result = 1; this.locked = false; } },
  };
  window.__board = board;
  const flags = () => 0x03 | (board.locked ? 0x08 : 0) | (board.statsLoaded ? 0x10 : 0) |
    (board.muted ? 0x20 : 0) | (board.result << 6);
  const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  async function op(fn) {
    if (board.busy) { board.overlaps++; throw new DOMException('GATT operation already in progress.', 'NetworkError'); }
    board.busy = true;
    try { await new Promise((r) => setTimeout(r, 15)); return fn(); } finally { board.busy = false; }
  }
  const status = {
    uuid: '55e75452-e2e1-498a-b8c8-314b46610003', properties: { read: true, write: false },
    readValue: () => op(() => new DataView(new Uint8Array([1, flags(), 0, 0, 0, 0, 0, 0, ...le32(board.makes), ...le32(board.misses)]).buffer)),
  };
  const command = {
    uuid: '55e75452-e2e1-498a-b8c8-314b46610004', properties: { read: false, write: true },
    writeValueWithResponse: (bytes) => op(() => {
      const [v, opcode, arg] = bytes;
      board.log.push([opcode, arg]);
      if (v !== 1) throw new DOMException('bad version', 'NotSupportedError');
      if ((opcode === 1 || opcode === 2) && board.locked) throw new DOMException('locked', 'NotAllowedError');
      if (opcode === 4) { board.locked = false; board.result = 0; }
      if (opcode === 5) { if (!board.locked) throw new DOMException('no putt', 'NotAllowedError'); board.misses++; board.result = 2; board.locked = false; }
      if (opcode === 6) { board.makes = 0; board.misses = 0; }
      if (opcode === 7) {
        if (!board.locked) throw new DOMException('no putt', 'NotAllowedError');
        board.endTimer = setTimeout(() => { if (board.locked) { board.misses++; board.result = 2; board.locked = false; } }, 400);
      }
      if (opcode === 8) board.muted = arg === 1;
    }),
  };
  const listeners = [];
  const device = {
    id: 'fake', name: 'ECE453 Main',
    addEventListener: (t, f) => { if (t === 'gattserverdisconnected') listeners.push(f); },
    removeEventListener: (t, f) => { const i = listeners.indexOf(f); if (i >= 0) listeners.splice(i, 1); },
    gatt: {
      get connected() { return board.connected; },
      connect: async () => { board.connected = true; return device.gatt; },
      disconnect: () => { board.connected = false; },
      getPrimaryService: async (uuid) => {
        if (uuid !== SERVICE) throw new DOMException('no service', 'NotFoundError');
        return { getCharacteristics: async () => [status, command] };
      },
    },
  };
  board.dropLink = () => { board.connected = false; listeners.slice().forEach((f) => f(new Event('gattserverdisconnected'))); };
  Object.defineProperty(navigator, 'bluetooth', {
    value: { requestDevice: async (options) => { board.requestOptions = options; return device; } },
  });
})();
