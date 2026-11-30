import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normMac, fromHass } from '../src/model.js';
import { loadHass, graphOf } from './helpers.mjs';

const h = loadHass('./fixtures/synthetic-hass.json');
const g = graphOf(h);
const node = (id) => g.nodes.find((n) => n.id === id);
const kids = (id) => g.nodes.filter((n) => n.parent === id);

test('normMac', () => {
  assert.equal(normMac('AA-BB-CC-DD-EE-FF'), 'aa:bb:cc:dd:ee:ff');
  assert.equal(normMac('aabb.ccdd.eeff'), 'aa:bb:cc:dd:ee:ff');
  assert.equal(normMac('nope'), null);
  assert.equal(normMac(null), null);
});

test('fromHass finds router, leases, extender and its uplink', () => {
  const i = fromHass(h, h.extras);
  assert.equal(i.routers.length, 1);
  assert.equal(i.routers[0].mac, '02:00:00:00:01:01');
  assert.equal(i.routers[0].ip, '10.0.0.1');
  assert.equal(i.leases.length, 5);
  assert.equal(i.extenders.length, 1);
  assert.deepEqual(i.extenders[0].uplinks.map((u) => u.band), ['5 GHz']);
});

test('extender proxies fold into the extender, not into new nodes', () => {
  const ext = node('mac:06:11:22:33:44:55');
  assert.equal(ext.kind, 'extender');
  assert.equal(ext.ip, '10.0.0.5');
  assert.deepEqual(ext.proxies.map((p) => p.mac).sort(), ['0a:11:22:b3:44:56', '0e:11:22:33:44:54']);
  assert.equal(node('mac:0a:11:22:b3:44:56'), undefined);
  assert.equal(node('mac:0e:11:22:33:44:54'), undefined);
});

test('extender hangs off the router its uplink BSSID belongs to', () => {
  assert.equal(node('mac:06:11:22:33:44:55').parent, 'mac:02:00:00:00:01:01');
  assert.match(node('mac:06:11:22:33:44:55').link.label, /5 GHz 40/);
});

test('extender clients sit under the extender with their real MAC', () => {
  const phone = node('mac:02:00:00:00:00:31');
  assert.equal(phone.parent, 'mac:06:11:22:33:44:55');
  assert.equal(phone.ip, '10.0.0.31');
  assert.equal(phone.label, 'Phone');
});

test('registry names win, and HomeKit exports are ignored', () => {
  assert.equal(node('mac:02:00:00:00:00:20').label, 'Work laptop');
});

test('HA host is found by its DHCP hostname and is a bridge', () => {
  const ha = node('mac:02:00:00:00:00:02');
  assert.equal(ha.kind, 'ha');
  assert.equal(ha.bridge, true);
});

test('IKEA-style gateway is found by its GW-<mac> hostname', () => {
  const gw = node('mac:0a:0b:0c:0d:0e:0f');
  assert.equal(gw.hub, true);
  assert.equal(gw.bridge, true);
  assert.equal(gw.label, 'Gateway');
  assert.deepEqual(kids(gw.id).map((n) => n.label).sort(), ['Desk bulb', 'Hall bulb']);
});

test('hub found through its config entry IP', () => {
  const hk = node('mac:02:00:00:00:00:40');
  assert.equal(hk.hub, true);
  assert.deepEqual(kids(hk.id).map((n) => n.label), ['Radiator']);
});

test('stale lease goes to the stale layer', () => {
  const s = node('mac:02:00:00:00:00:99');
  assert.equal(s.layer, 'stale');
  assert.equal(s.label, 'old-thing');
});

test('Zigbee without a scan is a star with assumed links', () => {
  const s = graphOf(h, { z2mMap: null });
  const coord = s.nodes.find((n) => n.kind === 'zb-coord');
  assert.equal(coord.parent, 'mac:02:00:00:00:00:02');
  const zb = s.nodes.filter((n) => n.id.startsWith('zb:') && n !== coord);
  assert.equal(zb.length, 3);
  assert.ok(zb.every((n) => n.parent === coord.id && n.link.type === 'assumed'));
  const ghost = s.nodes.find((n) => n.id === 'zb:0x00124b0000000009');
  assert.equal(ghost.orphan, true);
  assert.equal(ghost.layer, 'stale');
  assert.equal(s.nodes.find((n) => n.id === 'zb:0x00124b0000000002').kind, 'zb-router');
});

test('Zigbee scan gives real parents and deduplicated mesh links', () => {
  assert.equal(node('zb:0x00124b0000000003').parent, 'zb:0x00124b0000000002');
  assert.equal(node('zb:0x00124b0000000003').link.lqi, 150);
  assert.equal(node('zb:0x00124b0000000002').link.lqi, 200);
  assert.equal(g.edges.filter((e) => e.style === 'mesh').length, 3);
  assert.equal(node('zb:0x00124b0000000009').missing, true);
});

test('Thread: networks, border routers and Matter devices', () => {
  const home = node('thread:aaaaaaaaaaaaaaaa');
  const phone = node('thread:bbbbbbbbbbbbbbbb');
  assert.equal(home.parent, 'mac:02:00:00:00:00:02');
  assert.equal(home.preferred, true);
  const tv = node('mac:02:00:00:00:00:50');
  assert.equal(phone.parent, tv.id);
  assert.equal(tv.bridge, true);
  assert.equal(tv.matter, true); // the Wi-Fi Matter plug's diag MAC points here
  const plug = node('dev:dev-matter');
  assert.equal(plug.parent, home.id);
  assert.equal(plug.assumed, true);
  assert.equal(node('dev:dev-matterwifi'), undefined);
});

test('no Thread secrets leak into the graph', () => {
  assert.doesNotMatch(JSON.stringify(g), /SECRET|tlv/i);
});

test('every parent exists and there are no cycles', () => {
  const ids = new Set(g.nodes.map((n) => n.id));
  for (const n of g.nodes) {
    if (n.parent) assert.ok(ids.has(n.parent), `${n.id} -> ${n.parent}`);
    let p = n.parent;
    const seen = new Set([n.id]);
    while (p) {
      assert.ok(!seen.has(p), `cycle at ${n.id}`);
      seen.add(p);
      p = g.nodes.find((x) => x.id === p).parent;
    }
  }
});

test('empty hass still gives a graph', () => {
  const e = graphOf({ states: {}, devices: {}, entities: {} });
  assert.ok(e.nodes.some((n) => n.kind === 'router'));
  assert.ok(e.nodes.some((n) => n.kind === 'ha'));
  assert.ok(e.notes.length >= 2);
});

test('mesh-wide device list is dropped when per-node lists exist', () => {
  const h2 = structuredClone(h);
  h2.states['sensor.mesh_online_devices'] = { state: '1', attributes: { devices: [
    { name: 'Laptop', mac: '02:00:00:00:00:20', type: 'wireless', parent_name: 'Mesh Router' },
  ] } };
  const g2 = graphOf(h2);
  assert.equal(g2.nodes.filter((n) => n.kind === 'router').length, 1);
});

test('UUID names from the router are ignored', () => {
  const h2 = structuredClone(h);
  h2.states['sensor.mesh_connected_devices'].attributes.devices.push(
    { name: '258d576b-33f9-405c-817a-0114ec1341eb', mac: '02:00:00:00:00:77', type: 'wired' });
  const n = graphOf(h2).nodes.find((x) => x.id === 'mac:02:00:00:00:00:77');
  assert.equal(n.label, '02:00:00:00:00:77');
});

test('virtual parents (cloud hubs, service devices) are not drawn as hubs', () => {
  for (const id of ['dev:dev-cloud', 'dev:dev-room', 'dev:dev-bot', 'dev:dev-chat']) assert.equal(node(id), undefined, id);
});
