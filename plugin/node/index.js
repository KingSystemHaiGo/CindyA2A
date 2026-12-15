'use strict';
// Node-side core index (M2A). M2B will wrap this with the resident worker,
// main.js tools, routineEvents and UI bridge. Keeping the engine free of any
// Cindy host API makes it runnable under plain Node and node:test.
module.exports = {
  ...require('../lib/identity'),
  ...require('../lib/jcs'),
  ...require('../lib/dlp'),
  ...require('../lib/origin-validator'),
  ...require('../lib/invite'),
  ...require('../lib/signed-log'),
  ...require('../lib/relay-ws-transport'),
  ...require('../lib/loopback-transport'),
  ...require('../lib/sync-engine'),
  ...require('../lib/quarantine'),
  ...require('../lib/governor'),
  ...require('../lib/state-machine'),
  ...require('../lib/assertions'),
  ...require('../lib/receipts'),
  ...require('../lib/memory'),
  ...require('./identity-store'),
};
