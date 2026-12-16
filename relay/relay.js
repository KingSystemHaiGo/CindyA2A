#!/usr/bin/env node
'use strict';
// Root CLI entry for the self-hosted relay. Implementation lives inside the
// plugin bundle (plugin/lib/relay-server.js) so the Worker can also host the
// same relay in-process with zero external dependencies.
const mod = require('../plugin/lib/relay-server.js');
if (require.main === module) mod.runCli(process.argv.slice(2));
module.exports = mod;
