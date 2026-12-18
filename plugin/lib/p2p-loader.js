'use strict';
// Loads the deterministically vendored Hyperswarm bundle. Keeping the loader
// separate makes missing-platform failures friendly and surfaces
// E_P2P_UNAVAILABLE instead of a raw module resolution stack.
const path = require('node:path');

let cached = null;

function loadP2P() {
  if (cached) return cached;
  try {
    const mod = require(path.join(__dirname, 'p2p-deps', 'hyperswarm.bundle.cjs'));
    if (typeof mod !== 'function') {
      const e = new Error('E_P2P_UNAVAILABLE: vendored P2P transport bundle is invalid');
      e.code = 'E_P2P_UNAVAILABLE';
      throw e;
    }
    cached = mod;
    return cached;
  } catch (e) {
    if (e && e.code === 'E_P2P_UNAVAILABLE') throw e;
    const err = new Error('E_P2P_UNAVAILABLE: P2P transport is unavailable on this platform (' + (e && e.message ? e.message : String(e)) + ')');
    err.code = 'E_P2P_UNAVAILABLE';
    err.cause = e;
    throw err;
  }
}

function p2pPlatformSupported() {
  const supported = new Set(['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64']);
  return supported.has(process.platform + '-' + process.arch);
}

function createSwarm(opts = {}) {
  const Swarm = loadP2P();
  return new Swarm(opts);
}

module.exports = { loadP2P, createSwarm, p2pPlatformSupported };
