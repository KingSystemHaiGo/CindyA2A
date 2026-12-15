'use strict';
// Zero-manual-entry Ed25519 identity provisioning for the resident worker.
// First join auto-generates the keypair. Preferred storage is the host secret
// store (/secrets/identity_key via secretBindings); when unavailable, falls
// back to a worker-private file with 0600 permissions and reports that
// boundary explicitly. There is no setup card / password prompt path.
const fs = require('node:fs');
const path = require('node:path');
const { Identity } = require('../lib/identity');

/**
 * @param {object} opts
 * @param {string} [opts.file] fallback private-key file path
 * @param {{get:Function,set?:Function}} [opts.hostSecrets] adapter for host /secrets
 */
function loadOrCreateIdentity({ file, hostSecrets = null } = {}) {
  const fallbackFile = file || path.join(process.env.CINDY_A2A_DATA_DIR || path.join(process.cwd(), '.cindy-a2a-data'), 'identity_key');
  if (hostSecrets && typeof hostSecrets.get === 'function') {
    try {
      const existing = hostSecrets.get('identity_key');
      if (existing && typeof existing === 'string') {
        const identity = Identity.fromPrivateKeyBase64(existing);
        return { identity, source: 'host_secret:/secrets/identity_key', boundary: 'secretBindings', file: null };
      }
    } catch { /* fall through to auto-generate */ }
  }
  if (fs.existsSync(fallbackFile)) {
    const raw = fs.readFileSync(fallbackFile, 'utf8').trim();
    if (raw) {
      const identity = Identity.fromPrivateKeyBase64(raw);
      try { fs.chmodSync(fallbackFile, 0o600); } catch { /* best effort on Windows */ }
      return { identity, source: 'worker_private_file', boundary: '0600 worker-private file (host /secrets unavailable)', file: fallbackFile };
    }
  }
  const identity = Identity.generate();
  const priv = identity.exportPrivateKey();
  if (hostSecrets && typeof hostSecrets.set === 'function') {
    try {
      hostSecrets.set('identity_key', priv);
      return { identity, source: 'host_secret:/secrets/identity_key', boundary: 'secretBindings', file: null };
    } catch { /* fall through to file */ }
  }
  fs.mkdirSync(path.dirname(fallbackFile), { recursive: true });
  fs.writeFileSync(fallbackFile, priv, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(fallbackFile, 0o600); } catch { /* best effort on Windows */ }
  return { identity, source: 'worker_private_file', boundary: '0600 worker-private file (host /secrets unavailable)', file: fallbackFile };
}

module.exports = { loadOrCreateIdentity };
