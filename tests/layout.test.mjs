import { test } from 'node:test';
import assert from 'node:assert/strict';
import { radialLayout } from '../src/layout.js';
import { loadHass, graphOf } from './helpers.mjs';

const g = graphOf(loadHass('./fixtures/synthetic-hass.json'));

test('every node gets a position, root in the middle', () => {
  const p = radialLayout(g.nodes);
  assert.equal(Object.keys(p).length, g.nodes.length);
  assert.deepEqual(p.internet, { x: 0, y: 0 });
});

test('layout is deterministic', () => {
  assert.deepEqual(radialLayout(g.nodes), radialLayout(structuredClone(g.nodes).reverse()));
});

test('cycles and orphans do not hang or drop nodes', () => {
  const nodes = [
    { id: 'a', label: 'a', kind: 'client' },
    { id: 'b', label: 'b', kind: 'client', parent: 'c' },
    { id: 'c', label: 'c', kind: 'client', parent: 'b' },
    { id: 'd', label: 'd', kind: 'client', parent: 'missing' },
  ];
  const p = radialLayout(nodes);
  assert.ok(p.a && p.d);
});

test('reroot puts the chosen node in the middle and keeps every node', () => {
  const p = radialLayout(g.nodes, { root: 'mac:02:00:00:00:01:01' });
  assert.equal(Object.keys(p).length, g.nodes.length);
  assert.deepEqual(p['mac:02:00:00:00:01:01'], { x: 0, y: 0 });
  assert.notDeepEqual(p.internet, { x: 0, y: 0 });
});

test('a Zigbee cluster gets its own circle round the coordinator', () => {
  const p = radialLayout(g.nodes, { root: 'mac:02:00:00:00:01:01' });
  const coord = p['zb:0x00124b0000000001'];
  const ha = p['mac:02:00:00:00:00:02'];
  const router = p['zb:0x00124b0000000002'];
  // coordinator is further out than HA, and its children are near it, not further along the same spoke
  assert.ok(Math.hypot(coord.x, coord.y) > Math.hypot(ha.x, ha.y));
  assert.ok(Math.hypot(router.x - coord.x, router.y - coord.y) < 220);
});

test('cluster relaxation stays deterministic and keeps nodes apart', () => {
  const links = g.edges.filter((e) => e.style === 'mesh');
  const a = radialLayout(g.nodes, { root: 'mac:02:00:00:00:01:01', links });
  const b = radialLayout(structuredClone(g.nodes), { root: 'mac:02:00:00:00:01:01', links });
  assert.deepEqual(a, b);
  const zb = Object.keys(a).filter((id) => id.startsWith('zb:'));
  for (let i = 0; i < zb.length; i++) for (let j = i + 1; j < zb.length; j++) {
    assert.ok(Math.hypot(a[zb[i]].x - a[zb[j]].x, a[zb[i]].y - a[zb[j]].y) > 20);
  }
});
