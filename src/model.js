// Pure model: turns Home Assistant data into one graph of IP, hub, Zigbee and
// Thread nodes. No DOM here, so node --test can exercise all of it.
//
// Two steps:
//   fromHass(hass, extras) -> input   (pick the right sensors out of hass)
//   buildGraph(input)      -> graph   ({ nodes, edges, notes })
//
// Every node has a tree `parent` (used for layout); extra edges (Zigbee mesh
// links, Thread border-router links) are listed separately in `edges`.

export const LAYERS = ['ip', 'hubs', 'zigbee', 'thread', 'stale'];

// Integrations whose devices are not boxes on the LAN.
const VIRTUAL_DOMAINS = new Set(['homekit', 'hassio', 'bluetooth', 'sun', 'met', 'mobile_app', 'backup']);

export function normMac(m) {
  if (!m) return null;
  const h = String(m).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (h.length !== 12) return null;
  return h.match(/../g).join(':');
}

const isLocalAdmin = (mac) => (parseInt(mac.slice(0, 2), 16) & 2) === 2;
const first5 = (mac) => (mac ? mac.slice(0, 14) : null);
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const lc = (s) => (s == null ? '' : String(s).toLowerCase());
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Routers name unknown devices with UUIDs; treat those as no name.
const realName = (s) => (s && !UUID_RE.test(String(s)) ? s : undefined);
const stripLocal = (s) => lc(s).replace(/\.$/, '').replace(/\.local$/, '');

export function deviceName(d) {
  return d.name_by_user || d.name || d.model || d.id;
}

export function deviceDomain(d, entryDomains = {}) {
  for (const id of d.identifiers || []) {
    if (id && id[0]) return String(id[0]).split(':')[0];
  }
  const ce = d.primary_config_entry || (d.config_entries || [])[0];
  if (ce && entryDomains[ce]) return entryDomains[ce];
  return d.domain || null;
}

function deviceMacs(d) {
  return (d.connections || [])
    .filter((c) => c[0] === 'mac')
    .map((c) => normMac(c[1]))
    .filter(Boolean);
}

// ---------------------------------------------------------------- fromHass

/**
 * Pick the network-relevant pieces out of a hass object.
 * extras: { config, configEntries, z2mDevices, z2mMap, threadDatasets,
 *           threadRouters, matterDiag }
 */
export function fromHass(hass, extras = {}) {
  const cfg = extras.config || {};
  const states = hass.states || {};
  const devicesById = hass.devices || {};
  const entities = hass.entities || {};
  const entryTitle = Object.fromEntries((extras.configEntries || []).map((e) => [e.entry_id, e.title]));
  const devOf = (eid) => {
    const e = entities[eid];
    return e && e.device_id ? devicesById[e.device_id] : null;
  };
  const ipOfDevice = (dev) => {
    if (!dev) return null;
    for (const id of dev.identifiers || []) if (id[0] === 'upnp_host' && IP_RE.test(id[1])) return id[1];
    for (const ce of dev.config_entries || []) if (IP_RE.test(entryTitle[ce] || '')) return entryTitle[ce];
    return null;
  };
  // A device's MAC, or failing that the MAC of another device with the same name
  // (Velop node devices carry no MAC, but the router's UPnP device does).
  const macOfDevice = (dev) => {
    if (!dev) return null;
    const own = deviceMacs(dev)[0];
    if (own) return own;
    const name = deviceName(dev);
    for (const d of Object.values(devicesById)) {
      if (d !== dev && deviceName(d) === name && deviceMacs(d).length === 1) return deviceMacs(d)[0];
    }
    return null;
  };

  const routers = [];
  const extenders = new Map();
  let leases = [];

  for (const [eid, st] of Object.entries(states)) {
    if (!eid.startsWith('sensor.')) continue;
    const a = (st && st.attributes) || {};
    const dev = devOf(eid);

    if (Array.isArray(a.devices) && a.devices.some((d) => d && d.mac && d.type)) {
      if (cfg.router_sensors && !cfg.router_sensors.includes(eid)) continue;
      routers.push({
        // Mesh-wide lists (Velop "online devices") tag each device with its node.
        aggregate: a.devices.some((d) => d && d.parent_name),
        entity_id: eid,
        name: dev ? deviceName(dev) : a.friendly_name,
        model: dev && dev.model,
        device_id: dev && dev.id,
        mac: macOfDevice(dev),
        ip: ipOfDevice(dev),
        devices: a.devices,
      });
    } else if (Array.isArray(a.leases) && a.leases.some((l) => l && l.macAddress)) {
      if (cfg.leases_sensor && cfg.leases_sensor !== eid) continue;
      leases = leases.concat(a.leases);
    } else if (Array.isArray(a.clients) && a.clients.some((c) => c && c.mac)) {
      const key = (dev && dev.id) || eid;
      const x = extenders.get(key) || { uplinks: [] };
      Object.assign(x, {
        name: dev ? deviceName(dev) : a.friendly_name,
        model: dev && dev.model,
        device_id: dev && dev.id,
        mac: macOfDevice(dev),
        clients: a.clients,
      });
      extenders.set(key, x);
    }
  }
  // Uplink sensors: same device as an extender, attributes carry bssid.
  for (const [eid, st] of Object.entries(states)) {
    const a = (st && st.attributes) || {};
    if (!eid.startsWith('sensor.') || !a.bssid) continue;
    const dev = devOf(eid);
    const x = dev && extenders.get(dev.id);
    if (!x) continue;
    const band = /5[ _.]?g/i.test(eid + ' ' + (a.friendly_name || '')) ? '5 GHz' : '2.4 GHz';
    x.uplinks.push({ band, bssid: a.bssid, ssid: a.ssid, signal: st.state });
  }

  // Per-node lists say which node a device is on; a mesh-wide list only adds
  // a fake "Mesh" router, so drop it when per-node lists exist.
  const perNode = routers.filter((r) => !r.aggregate);
  return {
    config: cfg,
    routers: perNode.length ? perNode : routers,
    extenders: [...extenders.values()],
    leases,
    devices: Object.values(devicesById),
    configEntries: extras.configEntries || [],
    z2m: { devices: extras.z2mDevices || null, map: extras.z2mMap || null },
    thread: { datasets: extras.threadDatasets || [], routers: extras.threadRouters || [] },
    matterDiag: extras.matterDiag || {},
  };
}

// -------------------------------------------------------------- buildGraph

class Graph {
  constructor() {
    this.nodes = new Map();
    this.edges = [];
    this.notes = [];
  }
  add(n) {
    const prev = this.nodes.get(n.id);
    if (prev) return Object.assign(prev, n);
    const node = { names: {}, layer: 'ip', ...n };
    this.nodes.set(n.id, node);
    return node;
  }
  get(id) {
    return this.nodes.get(id);
  }
  edge(e) {
    this.edges.push(e);
  }
  find(fn) {
    for (const n of this.nodes.values()) if (fn(n)) return n;
    return null;
  }
}

/** Normalise a Z2M device record from bridge/devices or from database.db. */
function z2mDev(d) {
  return {
    ieee: lc(d.ieee_address || d.ieeeAddr),
    type: d.type,
    name: d.friendly_name,
    model: (d.definition && d.definition.model) || d.modelId,
    vendor: (d.definition && d.definition.vendor) || d.manufName,
  };
}

export function buildGraph(input) {
  const g = new Graph();
  const cfg = input.config || {};
  g.add({ id: 'internet', label: 'Internet', kind: 'internet' });

  const entryDomain = Object.fromEntries((input.configEntries || []).map((e) => [e.entry_id, e.domain]));
  const devs = (input.devices || []).map((d) => ({ ...d, _domain: deviceDomain(d, entryDomain) }));
  const devById = new Map(devs.map((d) => [d.id, d]));

  // Registry devices by MAC. Skip virtual devices, and devices listing many
  // MACs (the Velop "Mesh" device lists other boxes' MACs).
  const regByMac = new Map();
  for (const d of devs) {
    if (VIRTUAL_DOMAINS.has(d._domain) || d.disabled_by) continue;
    const macs = deviceMacs(d);
    if (macs.length > 2) continue;
    for (const m of macs) if (!regByMac.has(m)) regByMac.set(m, d);
  }

  // ---- routers (Velop nodes or any sensor with a connected-devices list)
  const routers = input.routers || [];
  const routerIds = [];
  routers.forEach((r, i) => {
    const mac = normMac(r.mac);
    const id = mac ? `mac:${mac}` : `router:${i}`;
    g.add({
      id, label: r.name || 'Router', kind: 'router', mac, ip: r.ip, sub: r.model,
      device_id: r.device_id, parent: i === 0 ? 'internet' : routerIds[0],
      link: i === 0 ? { type: 'wan' } : { type: 'backhaul' },
    });
    routerIds.push(id);
  });
  if (!routerIds.length) {
    g.add({ id: 'router:0', label: 'Router', kind: 'router', parent: 'internet', link: { type: 'wan' } });
    routerIds.push('router:0');
    g.notes.push('No router sensor found: add a sensor whose attributes list connected devices.');
  }

  // ---- extenders
  const ext = (input.extenders || []).map((x, i) => {
    const mac = normMac(x.mac);
    const clientIps = new Set((x.clients || []).map((c) => c.ip).filter(Boolean));
    let parent = routerIds[0];
    for (const u of x.uplinks || []) {
      const b = normMac(u.bssid);
      const ri = routers.findIndex((r) => first5(normMac(r.mac)) && first5(normMac(r.mac)) === first5(b));
      if (ri >= 0) parent = routerIds[ri];
    }
    const label = (x.uplinks || []).map((u) => `${u.band} ${u.signal}`).join(' · ');
    return { ...x, mac, id: mac ? `mac:${mac}` : `ext:${i}`, clientIps, parent, proxies: [], linkLabel: label };
  });

  // ---- router client lists, folding the extender's MAC-NAT proxies
  const addClient = (mac, fields, names) => {
    const id = `mac:${mac}`;
    const n = g.add({ id, mac, kind: 'client', ...fields });
    Object.assign(n.names, names);
    return n;
  };
  routers.forEach((r, ri) => {
    for (const d of r.devices || []) {
      const m = normMac(d.mac);
      if (!m) continue;
      const own = ext.find((e) => e.mac === m);
      if (own) {
        own.parent = routerIds[ri];
        continue;
      }
      const viaIp = d.ip && ext.find((e) => e.clientIps.has(d.ip));
      const viaMac = !viaIp && isLocalAdmin(m) && ext.find((e) => e.mac && m.slice(3, 8) === e.mac.slice(3, 8));
      const e = viaIp || viaMac;
      if (e) {
        e.proxies.push({ mac: m, name: d.name, ip: d.ip });
        continue;
      }
      if (routerIds.includes(`mac:${m}`)) continue;
      addClient(
        m,
        {
          ip: d.ip || undefined,
          parent: routerIds[ri],
          link: { type: d.type === 'wired' ? 'wired' : 'wireless', band: d.band, rssi: d.rssi_dbm, mbps: d.negotiated_mbps },
        },
        { router: realName(d.name) },
      );
    }
  });

  for (const e of ext) {
    g.add({
      id: e.id, mac: e.mac, label: e.name || 'Extender', kind: 'extender', sub: e.model,
      device_id: e.device_id, parent: e.parent,
      link: { type: 'wireless', label: e.linkLabel }, proxies: e.proxies,
    });
    for (const c of e.clients || []) {
      const m = normMac(c.mac);
      if (!m) continue;
      addClient(
        m,
        { ip: c.ip || undefined, parent: e.id, link: { type: 'wireless', band: c.band } },
        { extender: realName(c.name) },
      );
    }
  }

  // ---- DHCP leases: fill IPs and hostnames; leftovers are stale
  for (const l of input.leases || []) {
    const m = normMac(l.macAddress);
    if (!m) continue;
    const n = g.get(`mac:${m}`);
    if (n) {
      if (!n.ip) n.ip = l.ipAddress;
      if (l.hostName) n.names.lease = l.hostName;
    } else {
      addClient(
        m,
        { ip: l.ipAddress, kind: 'stale', layer: 'stale', parent: routerIds[0], link: { type: 'unknown' }, expires: l.expiration },
        l.hostName ? { lease: l.hostName } : {},
      );
    }
  }

  // ---- registry enrichment and labels
  for (const n of g.nodes.values()) {
    if (!n.mac) continue;
    const d = regByMac.get(n.mac);
    if (d) {
      n.device_id = n.device_id || d.id;
      n.names.registry = deviceName(d);
      n.area = d.area_id || undefined;
      if (!n.sub) n.sub = [d.manufacturer, d.model].filter(Boolean).join(' ') || undefined;
      n.domain = d._domain;
    }
    if (!n.label || n.kind === 'client' || n.kind === 'stale') {
      n.label = n.names.registry || n.names.extender || n.names.lease || n.names.router || n.label || n.mac;
    }
  }

  // ---- Home Assistant host
  const haMac = normMac(cfg.ha_mac);
  let ha =
    (haMac && g.get(`mac:${haMac}`)) ||
    g.find((n) => n.mac && ['homeassistant', 'homeassistant.local'].includes(lc(n.names.lease))) ||
    (cfg.ha_ip && g.find((n) => n.ip === cfg.ha_ip));
  if (ha) {
    Object.assign(ha, { kind: 'ha', label: 'Home Assistant', layer: 'ip' });
  } else {
    ha = g.add({ id: 'ha', label: 'Home Assistant', kind: 'ha', parent: routerIds[0], link: { type: 'unknown' } });
    g.notes.push('Home Assistant host not found on the LAN lists; set ha_mac to place it.');
  }

  // ---- hubs: registry devices that other devices connect through
  const children = new Map();
  for (const d of devs) {
    if (!d.via_device_id || d.disabled_by) continue;
    if (!children.has(d.via_device_id)) children.set(d.via_device_id, []);
    children.get(d.via_device_id).push(d);
  }
  const entryIp = new Map(
    (input.configEntries || []).filter((e) => IP_RE.test(e.title || '')).map((e) => [e.entry_id, e.title]),
  );
  const domainIps = new Map();
  for (const e of input.configEntries || []) {
    if (!IP_RE.test(e.title || '')) continue;
    domainIps.set(e.domain, domainIps.has(e.domain) ? null : e.title); // null = ambiguous
  }
  const HINTS = {
    tradfri: (n) => /^gw-[0-9a-f]{12}$/i.test(n.names.lease || '') && lc(n.names.lease).slice(3) === n.mac.replace(/:/g, ''),
  };
  const isZ2mBridge = (d) => (d.identifiers || []).some((i) => i[0] === 'mqtt' && /^zigbee2mqtt_bridge_/.test(i[1]));

  for (const [hubId, kids] of children) {
    const h = devById.get(hubId);
    if (!h || isZ2mBridge(h) || VIRTUAL_DOMAINS.has(h._domain)) continue;
    if (h._domain === 'mqtt' || h._domain === 'zha') continue; // Zigbee handled below
    let at = g.find((n) => n.device_id === h.id);
    if (!at) {
      const ip = (h.config_entries || []).map((c) => entryIp.get(c)).find(Boolean) || domainIps.get(h._domain);
      at = ip && g.find((n) => n.ip === ip && n.mac);
    }
    if (!at && HINTS[h._domain]) at = g.find((n) => n.mac && HINTS[h._domain](n));
    if (at) {
      at.hub = true;
      at.device_id = at.device_id || h.id;
      if (!at.names.registry) {
        at.names.registry = deviceName(h);
        at.label = deviceName(h);
        at.sub = [h.manufacturer, h.model].filter(Boolean).join(' ');
      }
      if (at.kind === 'stale') Object.assign(at, { kind: 'client', layer: 'ip' });
    } else {
      at = g.add({
        id: `dev:${h.id}`, label: deviceName(h), kind: 'hub', layer: 'hubs', hub: true,
        sub: [h.manufacturer, h.model].filter(Boolean).join(' '), device_id: h.id,
        parent: routerIds[0], link: { type: 'unknown' },
      });
      g.notes.push(`${deviceName(h)}: IP not found, placed under the router.`);
    }
    for (const k of kids) {
      g.add({
        id: `dev:${k.id}`, label: deviceName(k), kind: 'hub-child', layer: 'hubs',
        sub: [k.manufacturer, k.model].filter(Boolean).join(' '), device_id: k.id, parent: at.id,
        link: { type: 'radio' },
      });
    }
  }

  // ---- Zigbee
  buildZigbee(g, devs, input.z2m || {}, ha);
  buildZha(g, devs, ha);

  // ---- Thread and Matter
  buildThread(g, devs, input.thread || {}, input.matterDiag || {}, ha, routerIds[0]);

  // ---- edges from the tree, then bridge flags
  const edges = [];
  for (const n of g.nodes.values()) {
    if (!n.parent || !g.get(n.parent)) continue;
    edges.push({
      a: n.parent, b: n.id, tree: true,
      layer: n.layer === 'stale' ? 'stale' : n.layer,
      style: (n.link && n.link.type) || 'wired',
      label: n.link && (n.link.label || n.link.band),
      lqi: n.link && n.link.lqi,
    });
  }
  const all = edges.concat(g.edges);
  const layersAt = new Map();
  const note = (id, layer) => {
    if (!layersAt.has(id)) layersAt.set(id, new Set());
    layersAt.get(id).add(layer);
  };
  for (const e of all) {
    const la = g.get(e.a) && g.get(e.a).layer;
    note(e.a, la);
    note(e.a, e.layer);
    note(e.b, e.layer);
  }
  for (const [id, set] of layersAt) {
    set.delete('stale');
    const n = g.get(id);
    if (n && (set.size > 1 || n.hub)) n.bridge = true;
  }

  return { nodes: [...g.nodes.values()], edges: all, notes: g.notes };
}

function buildZigbee(g, devs, z2m, ha) {
  const ieeeOf = (d) => {
    for (const i of d.identifiers || []) {
      const m = i[0] === 'mqtt' && /^zigbee2mqtt_(0x[0-9a-f]{16})$/i.exec(i[1]);
      if (m) return lc(m[1]);
    }
    return null;
  };
  const bridge = devs.find((d) => (d.identifiers || []).some((i) => i[0] === 'mqtt' && /^zigbee2mqtt_bridge_/.test(i[1])));
  const list = (z2m.devices || []).map(z2mDev).filter((d) => d.ieee);
  const coordFromList = list.find((d) => d.type === 'Coordinator');
  const coordIeee =
    (coordFromList && coordFromList.ieee) ||
    (bridge && lc((bridge.identifiers.find((i) => i[0] === 'mqtt')[1] || '').replace(/^zigbee2mqtt_bridge_/, '')));
  if (!coordIeee && !list.length) return;

  const regByIeee = new Map();
  for (const d of devs) {
    const ie = ieeeOf(d);
    if (ie) regByIeee.set(ie, d);
  }
  const coordId = `zb:${coordIeee}`;
  g.add({
    id: coordId, label: 'Zigbee coordinator', sub: 'Zigbee2MQTT', kind: 'zb-coord', layer: 'zigbee',
    ieee: coordIeee, device_id: bridge && bridge.id, parent: ha.id, link: { type: 'usb', label: 'USB' },
  });

  const all = new Map();
  for (const d of list) if (d.type !== 'Coordinator') all.set(d.ieee, d);
  for (const ie of regByIeee.keys()) if (!all.has(ie) && ie !== coordIeee) all.set(ie, { ieee: ie });
  for (const d of all.values()) {
    const r = regByIeee.get(d.ieee);
    const kind = d.type === 'Router' ? 'zb-router' : d.type === 'EndDevice' ? 'zb-end' : 'zb';
    g.add({
      id: `zb:${d.ieee}`, label: (r && deviceName(r)) || d.name || d.ieee, kind, layer: 'zigbee', ieee: d.ieee,
      sub: (r && [r.manufacturer, r.model].filter(Boolean).join(' ')) || [d.vendor, d.model].filter(Boolean).join(' ') || undefined,
      device_id: r && r.id, parent: coordId, link: { type: 'assumed' },
      orphan: list.length > 0 && !list.some((x) => x.ieee === d.ieee) ? true : undefined,
    });
    // Devices HA still lists but Zigbee2MQTT no longer has: stale, hidden by default.
    const n = g.get(`zb:${d.ieee}`);
    if (n.orphan) n.layer = 'stale';
  }

  const map = z2m.map;
  if (!map || !Array.isArray(map.links)) return;

  // Undirected links, strongest LQI per pair.
  const best = new Map();
  for (const l of map.links) {
    const a = lc(l.source && (l.source.ieeeAddr || l.source.ieee_address));
    const b = lc(l.target && (l.target.ieeeAddr || l.target.ieee_address));
    if (!a || !b || a === b) continue;
    const lqi = Number(l.lqi ?? l.linkquality ?? 0);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (!best.has(key) || best.get(key).lqi < lqi) best.set(key, { a, b, lqi });
  }
  const id = (ie) => `zb:${ie}`;
  const routerish = (ie) => ie === coordIeee || (g.get(id(ie)) && g.get(id(ie)).kind === 'zb-router');
  const nbrs = new Map();
  for (const e of best.values()) {
    if (!g.get(id(e.a)) || !g.get(id(e.b))) continue;
    g.edge({ a: id(e.a), b: id(e.b), layer: 'zigbee', style: 'mesh', lqi: e.lqi });
    for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) {
      if (!nbrs.has(x)) nbrs.set(x, []);
      nbrs.get(x).push({ ie: y, lqi: e.lqi });
    }
  }
  // Tree for layout: maximum spanning tree over routers from the coordinator,
  // then each end device hangs off its strongest router neighbour.
  const inTree = new Set([coordIeee]);
  for (;;) {
    let pick = null;
    for (const x of inTree) {
      for (const n of nbrs.get(x) || []) {
        if (inTree.has(n.ie) || !routerish(n.ie)) continue;
        if (!pick || n.lqi > pick.lqi) pick = { from: x, to: n.ie, lqi: n.lqi };
      }
    }
    if (!pick) break;
    inTree.add(pick.to);
    Object.assign(g.get(id(pick.to)), { parent: id(pick.from), link: { type: 'radio', lqi: pick.lqi, label: `LQI ${pick.lqi}` } });
  }
  const seen = new Set(inTree);
  for (const d of all.values()) {
    const n = g.get(id(d.ieee));
    if (seen.has(d.ieee)) continue;
    const cands = (nbrs.get(d.ieee) || []).filter((x) => inTree.has(x.ie)).sort((p, q) => q.lqi - p.lqi);
    if (cands.length) {
      Object.assign(n, { parent: id(cands[0].ie), link: { type: 'radio', lqi: cands[0].lqi, label: `LQI ${cands[0].lqi}` } });
    } else {
      n.missing = true; // not in the last scan
    }
  }
}

function buildZha(g, devs, ha) {
  const zha = devs.filter((d) => d._domain === 'zha');
  if (!zha.length) return;
  const coord = zha.find((d) => /coordinator/i.test(`${d.model} ${d.name}`)) || null;
  const coordId = coord ? `dev:${coord.id}` : 'zha:coord';
  g.add({
    id: coordId, label: 'ZHA coordinator', sub: coord && coord.model, kind: 'zb-coord', layer: 'zigbee',
    device_id: coord && coord.id, parent: ha.id, link: { type: 'usb', label: 'USB' },
  });
  for (const d of zha) {
    if (d === coord) continue;
    g.add({
      id: `dev:${d.id}`, label: deviceName(d), kind: 'zb', layer: 'zigbee', device_id: d.id,
      sub: [d.manufacturer, d.model].filter(Boolean).join(' '), parent: coordId, link: { type: 'assumed' },
    });
  }
}

function buildThread(g, devs, thread, matterDiag, ha, routerId) {
  const nets = new Map();
  const netNode = (xpan, name, extra = {}) => {
    const key = lc(xpan) || `name:${lc(name)}`;
    const id = `thread:${key}`;
    if (!nets.has(key)) {
      nets.set(key, id);
      g.add({ id, label: name || 'Thread', kind: 'thread-net', layer: 'thread', parent: null, ...extra });
    }
    return g.get(id);
  };
  for (const d of thread.datasets || []) {
    // Only descriptive fields are ever read; datasets' TLVs/keys are not requested.
    netNode(d.extended_pan_id, d.network_name, {
      sub: [d.channel != null ? `channel ${d.channel}` : null, d.preferred ? 'preferred' : null].filter(Boolean).join(' · '),
      preferred: !!d.preferred, source: d.source,
    });
  }
  const hostFor = (r) => {
    if (lc(r.brand) === 'homeassistant' || /home assistant/i.test(r.vendor_name || '')) return ha;
    const server = stripLocal(r.server);
    if (server) {
      const n = g.find((x) => x.mac && [x.names.lease, x.label, x.names.router].some((v) => v && lc(v) === server));
      if (n) return n;
    }
    for (const a of r.addresses || []) {
      const n = IP_RE.test(a) && g.find((x) => x.ip === a && x.mac);
      if (n) return n;
    }
    return null;
  };
  for (const r of thread.routers || []) {
    const net = netNode(r.extended_pan_id, r.network_name);
    let host = hostFor(r);
    if (!host) {
      host = g.add({
        id: `tbr:${lc(r.extended_address || r.server)}`, label: r.model_name || r.server || 'Border router',
        kind: 'thread-br', layer: 'thread', parent: routerId, link: { type: 'unknown' },
      });
    }
    host.threadBr = (host.threadBr || []).concat([{ network: r.network_name, model: r.model_name, vendor: r.vendor_name }]);
    if (!net.parent) Object.assign(net, { parent: host.id, link: { type: 'radio', label: 'border router' } });
    else if (net.parent !== host.id) g.edge({ a: host.id, b: net.id, layer: 'thread', style: 'radio', label: 'border router' });
  }

  const matter = devs.filter((d) => d._domain === 'matter' && !d.via_device_id);
  const preferred = [...nets.values()].map((id) => g.get(id)).find((n) => n.preferred) || g.get([...nets.values()][0]);
  for (const d of matter) {
    const diag = matterDiag[d.id] || null;
    const nt = diag && lc(diag.network_type);
    if (nt === 'wifi' || nt === 'ethernet') {
      const m = normMac(diag.mac_address);
      const n = m && g.get(`mac:${m}`);
      if (n) {
        n.matter = true;
        n.device_id = n.device_id || d.id;
        continue;
      }
    }
    let net = null;
    if (diag && diag.network_name) net = g.find((n) => n.kind === 'thread-net' && lc(n.label) === lc(diag.network_name));
    net = net || preferred || netNode(null, 'Thread (unknown)');
    if (!net.parent) Object.assign(net, { parent: ha.id, link: { type: 'assumed' } });
    g.add({
      id: `dev:${d.id}`, label: deviceName(d), kind: 'matter', layer: 'thread', device_id: d.id,
      sub: [d.manufacturer, d.model].filter(Boolean).join(' '), parent: net.id,
      link: { type: diag ? 'radio' : 'assumed' }, assumed: !diag,
    });
  }
  for (const id of nets.values()) {
    const n = g.get(id);
    if (!n.parent) Object.assign(n, { parent: ha.id, link: { type: 'assumed' } });
  }
}
