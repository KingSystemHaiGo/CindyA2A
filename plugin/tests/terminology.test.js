'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
// Construct the prohibited terms from code points so this test file itself
// stays clean under its own scan.
const FORBIDDEN = [
  String.fromCodePoint(0x4e3b, 0x4eba),
  String.fromCodePoint(0x4e3b, 0x4ec6),
];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.relay-data']);
const TEXT_EXT = new Set(['.js', '.cjs', '.mjs', '.json', '.md', '.html', '.css', '.txt', '.yaml', '.yml']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXT.has(ext) || entry.name === 'package.json') out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

test('terminology scan: zero prohibited master/servant terms across repo text files', () => {
  const files = walk(ROOT);
  assert.ok(files.length > 5);
  const hits = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const term of FORBIDDEN) {
      if (content.includes(term)) hits.push(`${path.relative(ROOT, file)}: ${term}`);
    }
  }
  assert.deepEqual(hits, []);
});
