// Turn the private snapshots in fixtures-local/ into the fake-hass shape the
// tests and dev preview use (fixtures-local/hass.json, git-ignored).
import { readFileSync, writeFileSync } from 'node:fs';

const rd = (f) => JSON.parse(readFileSync(`fixtures-local/${f}`, 'utf8'));
const reg = rd('registry_snapshot.json');
const ip = rd('ip_states.json');
const z2m = rd('z2m_db_slim.json');

const devices = Object.fromEntries(reg.devices.map((d) => [d.id, d]));
const byName = (domain, name) => reg.devices.find((d) => d.domain === domain && d.name === name);
const velop = byName('linksys_velop', ip._velop_node.name);
const re200 = reg.devices.find((d) => d.domain === 'tplink_re200' && !d.via_device_id);

const states = {};
const entities = {};
for (const [eid, st] of Object.entries(ip)) {
  if (eid.startsWith('_')) continue;
  states[eid] = st;
  const dev = eid.includes(ip._velop_node.name.toLowerCase()) ? velop : eid.includes('tp_link_re200') ? re200 : null;
  entities[eid] = { entity_id: eid, device_id: dev ? dev.id : null, platform: dev ? dev.domain : 'rest' };
}
const out = {
  states, devices, entities,
  extras: {
    configEntries: reg.config_entries,
    z2mDevices: z2m.map((d) => ({ ieee_address: d.ieeeAddr, type: d.type, friendly_name: d.friendly_name })),
    z2mMap: null, threadDatasets: [], threadRouters: [], matterDiag: {},
  },
};
writeFileSync('fixtures-local/hass.json', JSON.stringify(out));
console.log('wrote fixtures-local/hass.json', { velop: !!velop, re200: !!re200 });
