'use strict';
// Length-prefixed frames + minimal TCP multiplexer over a single duplex P2P
// stream. The relay's existing WebSocket/HTTP protocol is tunneled untouched,
// so P2P reuses the exact same auth, admission, signed-log and replay rules.
const net = require('node:net');

const MAX_FRAME_BYTES = 1_048_576;
const MAX_MUX_STREAMS = 32;
const MAX_PENDING_BYTES = 1_048_576;
const MUX_OPEN = 1;
const MUX_DATA = 2;
const MUX_CLOSE = 3;

function encodeFrame(payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  return Buffer.concat([head, data]);
}

function attachFrameReader(socket, onFrame, opts = {}) {
  const max = opts.maxFrameBytes || MAX_FRAME_BYTES;
  let buf = Buffer.alloc(0);
  let handler = onFrame;
  const feed = (chunk) => {
    if (handler === null) return;
    try {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len > max) {
          const e = new Error('E_FRAME_TOO_LARGE: frame exceeds limit');
          e.code = 'E_FRAME_TOO_LARGE';
          throw e;
        }
        if (buf.length < 4 + len) return;
        const frame = Buffer.from(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
        handler(frame);
        if (handler === null) return;
      }
    } catch (e) {
      try { socket.destroy(e); } catch { /* ignore */ }
    }
  };
  socket.on('data', feed);
  return {
    setHandler(next) { handler = next; },
    detach() { handler = null; buf = Buffer.alloc(0); },
  };
}

function sendJsonFrame(socket, obj) {
  try { socket.write(encodeFrame(Buffer.from(JSON.stringify(obj), 'utf8'))); return true; } catch { return false; }
}

function sendBinaryFrame(socket, payload) {
  try { socket.write(encodeFrame(payload)); return true; } catch { return false; }
}

function parseJsonFrame(frame) {
  try { const v = JSON.parse(frame.toString('utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

function muxOpen(streamId) {
  const b = Buffer.alloc(5); b[0] = MUX_OPEN; b.writeUInt32BE(streamId, 1); return b;
}
function muxData(streamId, data) {
  const b = Buffer.alloc(5); b[0] = MUX_DATA; b.writeUInt32BE(streamId, 1);
  return Buffer.concat([b, data]);
}
function muxClose(streamId) {
  const b = Buffer.alloc(5); b[0] = MUX_CLOSE; b.writeUInt32BE(streamId, 1); return b;
}
function parseMuxFrame(frame) {
  if (!frame || frame.length < 5) return null;
  const type = frame[0];
  const streamId = frame.readUInt32BE(1);
  if (type === MUX_OPEN || type === MUX_CLOSE) return { type, streamId };
  if (type === MUX_DATA) return { type, streamId, data: frame.subarray(5) };
  return null;
}

class MuxHost {
  constructor({ send, frameStream, relayPort, maxStreams = MAX_MUX_STREAMS }) {
    this.send = send;
    this.frameStream = frameStream;
    this.relayPort = relayPort;
    this.maxStreams = maxStreams;
    this.streams = new Map();
    this.closed = false;
    this.frameStream.setHandler((frame) => this._onFrame(frame));
  }

  _onFrame(frame) {
    if (this.closed) return;
    const m = parseMuxFrame(frame);
    if (!m) return;
    if (m.type === MUX_OPEN) return this._open(m.streamId);
    const conn = this.streams.get(m.streamId);
    if (!conn) return;
    if (m.type === MUX_DATA) {
      if (conn.socket) {
        try { conn.socket.write(Buffer.from(m.data)); } catch { /* closed */ }
      } else if (conn.pendingBytes + m.data.length <= MAX_PENDING_BYTES) {
        conn.pending.push(Buffer.from(m.data));
        conn.pendingBytes += m.data.length;
      } else {
        this._closeStream(m.streamId);
      }
    } else if (m.type === MUX_CLOSE) {
      if (conn.socket) { try { conn.socket.end(); } catch { /* ignore */ } }
      this._closeStream(m.streamId);
    }
  }

  _open(streamId) {
    if (this.closed) return;
    if (this.streams.size >= this.maxStreams) {
      try { this.send(muxClose(streamId)); } catch { /* ignore */ }
      return;
    }
    if (this.streams.has(streamId)) return;
    const conn = { streamId, socket: null, pending: [], pendingBytes: 0, closed: false };
    this.streams.set(streamId, conn);
    const sock = net.connect({ host: '127.0.0.1', port: this.relayPort });
    conn.socket = sock;
    sock.on('connect', () => {
      for (const chunk of conn.pending) {
        try { sock.write(chunk); } catch { /* ignore */ }
      }
      conn.pending = [];
      conn.pendingBytes = 0;
    });
    sock.on('data', (chunk) => { if (!conn.closed) { try { this.send(muxData(streamId, chunk)); } catch { /* ignore */ } } });
    sock.on('end', () => { if (!conn.closed) { try { this.send(muxClose(streamId)); } catch { /* ignore */ } } this._closeStream(streamId); });
    sock.on('error', () => { if (!conn.closed) { try { this.send(muxClose(streamId)); } catch { /* ignore */ } } this._closeStream(streamId); });
    sock.on('close', () => { if (!conn.closed) { try { this.send(muxClose(streamId)); } catch { /* ignore */ } } this._closeStream(streamId); });
  }

  _closeStream(streamId) {
    const conn = this.streams.get(streamId);
    if (!conn) return;
    conn.closed = true;
    this.streams.delete(streamId);
    if (conn.socket) { try { conn.socket.destroy(); } catch { /* ignore */ } }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.frameStream.detach();
    for (const id of [...this.streams.keys()]) {
      const conn = this.streams.get(id);
      try { this.send(muxClose(id)); } catch { /* ignore */ }
      if (conn && conn.socket) { try { conn.socket.destroy(); } catch { /* ignore */ } }
    }
    this.streams.clear();
  }
}

class MuxClient {
  constructor({ send, frameStream, flushData = null, maxStreams = MAX_MUX_STREAMS }) {
    this.send = send;
    this.frameStream = frameStream;
    this.flushData = flushData;
    this.maxStreams = maxStreams;
    this.nextId = 1;
    this.streams = new Map();
    this.closed = false;
    this.frameStream.setHandler((frame) => this._onFrame(frame));
  }

  _onFrame(frame) {
    if (this.closed) return;
    const m = parseMuxFrame(frame);
    if (!m) return;
    const conn = this.streams.get(m.streamId);
    if (!conn) {
      if (m.type === MUX_CLOSE) return;
      return;
    }
    if (m.type === MUX_DATA) {
      try { conn.socket.write(Buffer.from(m.data)); } catch { /* ignore */ }
    } else if (m.type === MUX_CLOSE) {
      this._closeStream(m.streamId, true);
    }
  }

  _closeStream(streamId, signalRemote) {
    const conn = this.streams.get(streamId);
    if (!conn) return;
    if (conn.closed) return;
    conn.closed = true;
    this.streams.delete(streamId);
    if (signalRemote) { try { this.send(muxClose(streamId)); } catch { /* ignore */ } }
    try { conn.socket.destroy(); } catch { /* ignore */ }
  }

  accept(localSocket) {
    if (this.closed) { localSocket.destroy(); return; }
    if (this.streams.size >= this.maxStreams) { localSocket.destroy(); return; }
    if (typeof this.flushData === 'function' && !this.flushData()) { localSocket.destroy(); return; }
    const streamId = this.nextId++;
    const conn = { streamId, socket: localSocket, closed: false };
    this.streams.set(streamId, conn);
    try { this.send(muxOpen(streamId)); } catch { localSocket.destroy(); this.streams.delete(streamId); return; }
    localSocket.on('data', (chunk) => { if (!conn.closed) { try { this.send(muxData(streamId, chunk)); } catch { /* ignore */ } } });
    localSocket.on('end', () => this._closeStream(streamId, true));
    localSocket.on('error', () => this._closeStream(streamId, true));
    localSocket.on('close', () => this._closeStream(streamId, true));
  }

  dropAll(signalRemote = false) {
    for (const id of [...this.streams.keys()]) this._closeStream(id, signalRemote);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.frameStream.detach();
    this.dropAll(true);
  }
}

module.exports = {
  MAX_FRAME_BYTES,
  MAX_MUX_STREAMS,
  attachFrameReader,
  encodeFrame,
  sendJsonFrame,
  sendBinaryFrame,
  parseJsonFrame,
  muxOpen, muxData, muxClose, parseMuxFrame,
  MuxHost, MuxClient,
};
