'use strict';
// Minimal RFC6455 WebSocket client (zero external deps) with SSRF-safe origin
// handling: no redirects, DNS resolved once and every address validated, and
// for wss:// the server certificate SPKI SHA-256 pin is enforced on the exact
// socket we connect to.
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { validateRelayOrigin, validateResolvedAddress, spkiFingerprintFromCert } = require('./origin-validator');

function constantTimeEqualHex(aHex, bHex) {
  try {
    if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    return a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload, mask = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | (opcode & 0x0f);
  if (mask) {
    header[1] |= 0x80;
    const key = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i % 4];
    return Buffer.concat([header, key, masked]);
  }
  return Buffer.concat([header, data]);
}

class WsClient extends EventEmitter {
  constructor(socket, { maxFrameBytes = 1_048_576 } = {}) {
    super();
    this.socket = socket;
    this.maxFrameBytes = maxFrameBytes;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.pendingMessages = [];
    this.on('newListener', (event) => {
      if (event === 'message') {
        queueMicrotask(() => {
          while (this.pendingMessages.length && this.listenerCount('message') > 0) {
            this.emit('message', this.pendingMessages.shift());
          }
        });
      }
    });
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('close', () => this._finish());
    this.socket.on('error', (err) => { this.emit('error', err); this._finish(); });
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  feed(chunk) { this._onData(chunk); }

  _onData(chunk) {
    if (this.closed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      while (this.buf.length >= 2) {
        const b0 = this.buf[0];
        const b1 = this.buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        if (masked) throw Object.assign(new Error('server frames must not be masked'), { code: 'E_WS_PROTOCOL' });
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (this.buf.length < 4) return;
          len = this.buf.readUInt16BE(2); offset = 4;
        } else if (len === 127) {
          if (this.buf.length < 10) return;
          const big = this.buf.readBigUInt64BE(2);
          if (big > BigInt(this.maxFrameBytes)) throw Object.assign(new Error('frame too large'), { code: 'E_FRAME_TOO_LARGE' });
          len = Number(big); offset = 10;
        }
        if (len > this.maxFrameBytes) throw Object.assign(new Error('frame too large'), { code: 'E_FRAME_TOO_LARGE' });
        if (this.buf.length < offset + len) return;
        const payload = Buffer.from(this.buf.subarray(offset, offset + len));
        this.buf = this.buf.subarray(offset + len);
        this._handleFrame(fin, opcode, payload);
        if (this.closed) return;
      }
    } catch (e) {
      this.emit('error', e);
      this.close(1009);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) { this.close(1000); return; }
    if (opcode === 0x9) { try { this.socket.write(encodeFrame(0xa, payload, true)); } catch { /* ignore */ } return; }
    if (opcode === 0xa) return;
    if (opcode === 0x2) { this.close(1003); return; }
    if (opcode === 0x1 || opcode === 0x0) {
      if (opcode === 0x1) this.fragments = [];
      this.fragments.push(payload);
      const total = this.fragments.reduce((n, b) => n + b.length, 0);
      if (total > this.maxFrameBytes) { this.emit('error', Object.assign(new Error('message too large'), { code: 'E_FRAME_TOO_LARGE' })); this.close(1009); return; }
      if (fin) {
        const text = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        if (this.listenerCount('message') > 0) this.emit('message', text);
        else this.pendingMessages.push(text);
      }
      return;
    }
    this.close(1002);
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    this.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8'), true));
    return true;
  }

  sendJson(obj) { return this.sendText(JSON.stringify(obj)); }

  close(code = 1000) {
    if (this.closed) return;
    try {
      const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(0x8, p, true));
    } catch { /* ignore */ }
    try { this.socket.end(); } catch { /* ignore */ }
    this._finish();
  }
}

function connectWs(origin, options = {}) {
  const { spkiFingerprint, timeoutMs = 5000, maxFrameBytes = 1_048_576, lookup = null } = options;
  const v = validateRelayOrigin(origin, { spkiFingerprint });
  if (!v.ok) {
    const err = new Error(`${v.code}: ${v.reason}`);
    err.code = v.code;
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket && socket.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    let socket = null;
    const timer = setTimeout(() => fail(Object.assign(new Error('E_WS_TIMEOUT: connect timeout'), { code: 'E_WS_TIMEOUT' })), timeoutMs);

    async function open() {
      let targetIp = v.host;
      let servername;
      if (v.transport === 'ws') {
        socket = net.connect({ host: v.host, port: v.port });
      } else {
        if (net.isIP(v.host) === 0) {
          const answers = await (lookup ? lookup(v.host, { all: true, verbatim: true }) : dns.lookup(v.host, { all: true, verbatim: true }));
          if (!answers || answers.length === 0) return fail(Object.assign(new Error('E_DNS_FAILED: no address'), { code: 'E_DNS_FAILED' }));
          // Every resolved answer must be a permitted unicast address.
          for (const a of answers) {
            const rv = validateResolvedAddress(a.address);
            if (!rv.ok) return fail(Object.assign(new Error(`${rv.code}: ${rv.reason}`), { code: rv.code }));
          }
          targetIp = answers[0].address;
          servername = v.host;
        }
        if (v.spki) {
          // Pinned self-signed mode: pin SPKI ourselves; standard CA verification is replaced by the pin.
          socket = tls.connect({ host: targetIp, port: v.port, servername, rejectUnauthorized: false });
        } else {
          // Standard public CA mode: enforce chain + hostname validation, still on the resolved IP.
          socket = tls.connect({ host: targetIp, port: v.port, servername, rejectUnauthorized: true });
        }
      }
      socket.once('error', (e) => {
        if (v.transport === 'wss' && !v.spki && e && /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|TLS/.test(String(e.code || ''))) {
          return fail(Object.assign(new Error('E_TLS_CERT: ' + e.message), { code: 'E_TLS_CERT', tlsCode: e.code }));
        }
        fail(e);
      });
      const onConnected = () => {
        if (v.transport === 'wss') {
          if (v.spki) {
            try {
              const cert = socket.getPeerCertificate(true);
              if (!cert || !cert.raw) return fail(Object.assign(new Error('E_SPKI_MISSING: no peer certificate'), { code: 'E_SPKI_MISSING' }));
              const fp = spkiFingerprintFromCert(cert.raw);
              // Constant-time comparison of the 32-byte SPKI SHA-256 digest.
              if (!constantTimeEqualHex(fp.hex, v.spki.hex)) {
                return fail(Object.assign(new Error('E_SPKI_MISMATCH: certificate SPKI pin mismatch'), { code: 'E_SPKI_MISMATCH' }));
              }
            } catch (e) {
              return fail(Object.assign(new Error(`E_SPKI_INVALID: ${e.message}`), { code: 'E_SPKI_INVALID' }));
            }
          } else if (!socket.authorized) {
            return fail(Object.assign(new Error('E_TLS_CERT: certificate chain or hostname verification failed'), { code: 'E_TLS_CERT' }));
          }
        }
        sendHandshake();
      };
      if (v.transport === 'wss') socket.once('secureConnect', onConnected);
      else socket.once('connect', onConnected);

      function sendHandshake() {
        const key = crypto.randomBytes(16).toString('base64');
        const hostHeader = `${v.host.includes(':') ? `[${v.host}]` : v.host}${(v.transport === 'ws' && v.port !== 80) || (v.transport === 'wss' && v.port !== 443) ? `:${v.port}` : ''}`;
        const req = [
          'GET / HTTP/1.1',
          `Host: ${hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n');
        socket.write(req);
        let headerBuf = Buffer.alloc(0);
        const onData = (chunk) => {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const idx = headerBuf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (headerBuf.length > 32 * 1024) fail(Object.assign(new Error('E_WS_HANDSHAKE: oversized headers'), { code: 'E_WS_HANDSHAKE' }));
            return;
          }
          socket.removeListener('data', onData);
          const head = headerBuf.subarray(0, idx).toString('utf8');
          const rest = headerBuf.subarray(idx + 4);
          const lines = head.split('\r\n');
          const status = lines[0] || '';
          const code = Number((status.match(/^HTTP\/1\.1 (\d{3})/) || [])[1] || 0);
          if (code >= 300 && code < 400) return fail(Object.assign(new Error('E_REDIRECT_REFUSED: redirects are forbidden'), { code: 'E_REDIRECT_REFUSED' }));
          if (code !== 101) return fail(Object.assign(new Error(`E_WS_HANDSHAKE: unexpected status ${code || status}`), { code: 'E_WS_HANDSHAKE' }));
          const headers = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
          }
          const expected = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
          if (headers['sec-websocket-accept'] !== expected) {
            return fail(Object.assign(new Error('E_WS_HANDSHAKE: bad Sec-WebSocket-Accept'), { code: 'E_WS_HANDSHAKE' }));
          }
          const client = new WsClient(socket, { maxFrameBytes });
          if (rest.length) client.feed(rest);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(client);
          }
        };
        socket.on('data', onData);
      }
    }
    open().catch((e) => fail(e));
  });
}

module.exports = { connectWs, WsClient, encodeFrame, constantTimeEqualHex };
