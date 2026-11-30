// Runs only where the private snapshot exists (never in CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { graphOf, hasLocal, localFixture } from './helpers.mjs';

test('private snapshot builds a sensible graph', { skip: !hasLocal && 'no fixtures-local/hass.json' }, () => {
  const h = JSON.parse(readFileSync(localFixture));
  const g = graphOf(h);
  const kinds = {};
  for (const n of g.nodes) kinds[n.kind] = (kinds[n.kind] || 0) + 1;
  assert.equal(kinds.extender, 1);
  assert.equal(kinds.ha, 1);
  const ext = g.nodes.find((n) => n.kind === 'extender');
  assert.equal(ext.proxies.length, 2);
  const hubs = g.nodes.filter((n) => n.hub);
  assert.ok(hubs.some((n) => g.nodes.filter((c) => c.parent === n.id).length >= 8));
  assert.ok(g.nodes.filter((n) => n.layer === 'zigbee').length >= 45);
});
