import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

test('build produces one standalone script', () => {
  execFileSync(process.execPath, ['scripts/build.mjs']);
  const js = readFileSync('dist/network-map-card.js', 'utf8');
  assert.doesNotMatch(js, /^\s*(import|export) /m);
  assert.match(js, /customElements\.define\('network-map-card'/);
  execFileSync(process.execPath, ['--check', 'dist/network-map-card.js']);
});
