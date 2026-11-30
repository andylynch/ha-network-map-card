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
