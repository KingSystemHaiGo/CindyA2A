'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../plugin/node/index');
const { createRelay } = require('../relay/relay');

function tmpDir(prefix = 'cindy-a2a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startRelay(options = {}) {
  const dataDir = options.dataDir || tmpDir('cindy-a2a-relay-');
  const relay = createRelay({
    guildId: options.guildId || 'guild_test',
    dataDir,
    host: '127.0.0.1',
    port: 0,
    ...options,
  });
  const addr = await relay.listen(options.port || 0, '127.0.0.1');
  return {
    relay,
    addr,
    origin: `ws://127.0.0.1:${addr.port}`,
    async close() {
      await relay.close();
      if (!options.keepDataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeIdentity() {
  return core.Identity.generate();
}

function makeLog(guildId, identity) {
  const log = new core.SignedLog({ guildId, identity });
  log.bootstrapFounder();
  return log;
}

function inviteFor(relay, guildId, token, extra = {}) {
  return {
    origin: `ws://127.0.0.1:${relay.addr.port}`,
    guildId,
    guildFingerprint: guildId,
    joinToken: token,
    ...extra,
  };
}

module.exports = {
  ...core,
  createRelay,
  tmpDir,
  startRelay,
  makeIdentity,
  makeLog,
  inviteFor,
};
