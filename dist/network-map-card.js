/* network-map-card, MIT licence. Built from src/ by scripts/build.mjs. */
(() => {
// ---- src/model.js
// Pure model: turns Home Assistant data into one graph of IP, hub, Zigbee and
// Thread nodes. No DOM here, so node --test can exercise all of it.
//
// Two steps:
//   fromHass(hass, extras) -> input   (pick the right sensors out of hass)
//   buildGraph(input)      -> graph   ({ nodes, edges, notes })
//
// Every node has a tree `parent` (used for layout); extra edges (Zigbee mesh
// links, Thread border-router links) are listed separately in `edges`.

const LAYERS = ['ip', 'hubs', 'zigbee', 'thread', 'stale'];

// Integrations whose devices are not boxes on the LAN.
const VIRTUAL_DOMAINS = new Set(['homekit', 'hassio', 'bluetooth', 'sun', 'met', 'mobile_app', 'backup']);

function normMac(m) {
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

function deviceName(d) {
  return d.name_by_user || d.name || d.model || d.id;
}

function deviceDomain(d, entryDomains = {}) {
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
function fromHass(hass, extras = {}) {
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

function buildGraph(input) {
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
    if (!h || isZ2mBridge(h) || VIRTUAL_DOMAINS.has(h._domain) || h.entry_type === 'service') continue;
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
      // Not found on the network: an integration's virtual parent (a cloud
      // account, a bot), not a box on the LAN. Leave it off the map.
      continue;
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

// ---- src/layout.js
// Deterministic radial layout. The root sits in the middle, each depth is a
// ring, and every subtree gets an arc in proportion to its (damped) size.
// Cluster roots (the Zigbee coordinator) get a full circle of their own,
// pushed out from their parent, so a deep mesh doesn't collapse into a spike.
// Same graph in, same positions out, so nodes don't jump on each refresh.

const KIND_ORDER = ['router', 'extender', 'ha', 'client', 'hub', 'thread-br', 'stale', 'zb-coord', 'thread-net'];

// Big fan-outs (a 60-device star) would otherwise take most of the circle.
const DAMP = 0.6;
const CLUSTER_WEIGHT = 3;

function radius(depth, ring = 120) {
  // Roomier inner rings (many LAN clients), tighter outer ones.
  return depth === 0 ? 0 : Math.round(ring * 1.6 * depth ** 0.75);
}

function radialLayout(nodes, opts = {}) {
  const ring = opts.ring || 120;
  const clusterKinds = new Set(opts.clusterKinds || ['zb-coord']);
  nodes = reroot(nodes, opts.root);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  const roots = [];
  for (const n of nodes) {
    if (n.parent && byId.has(n.parent) && n.parent !== n.id) {
      if (!kids.has(n.parent)) kids.set(n.parent, []);
      kids.get(n.parent).push(n.id);
    } else {
      roots.push(n.id);
    }
  }
  const rank = (id) => {
    const k = KIND_ORDER.indexOf(byId.get(id).kind);
    return k < 0 ? KIND_ORDER.length : k;
  };
  for (const list of kids.values()) {
    list.sort((a, b) => rank(a) - rank(b) || String(byId.get(a).label).localeCompare(String(byId.get(b).label)) || (a < b ? -1 : 1));
  }
  const [main, ...rest] = roots;
  if (main === undefined) return {};
  if (rest.length) kids.set(main, (kids.get(main) || []).concat(rest));

  const isCluster = (id) => id !== main && clusterKinds.has(byId.get(id).kind) && (kids.get(id) || []).length > 0;

  // Weights; a cluster counts as a fixed small slice of its parent's arc.
  const weight = new Map();
  const visiting = new Set();
  const w = (id, inCluster) => {
    const key = `${inCluster ? 'c' : 'm'}:${id}`;
    if (weight.has(key)) return weight.get(key);
    if (visiting.has(key)) return 1; // cycle guard
    visiting.add(key);
    let v;
    if (!inCluster && isCluster(id)) v = CLUSTER_WEIGHT;
    else {
      const k = kids.get(id) || [];
      v = k.length ? Math.max(1, k.reduce((s, c) => s + w(c, inCluster), 0) ** DAMP) : 1;
    }
    visiting.delete(key);
    weight.set(key, v);
    return v;
  };

  const pos = {};
  const placed = new Set();

  // Lay out a subtree radially around (ox, oy); returns nothing, fills pos.
  const fan = (id, depth, a0, a1, ox, oy, rfn, inCluster, deferred) => {
    if (placed.has(id)) return;
    placed.add(id);
    const a = (a0 + a1) / 2;
    const r = rfn(depth);
    pos[id] = { x: ox + r * Math.cos(a), y: oy + r * Math.sin(a) };
    if (!inCluster && depth > 0 && isCluster(id)) {
      deferred.push({ id, a, parentR: rfn(depth - 1) });
      return;
    }
    const k = kids.get(id) || [];
    const tot = k.reduce((s, c) => s + w(c, inCluster), 0) || 1;
    let s = a0;
    for (const c of k) {
      const span = ((a1 - a0) * w(c, inCluster)) / tot;
      fan(c, depth + 1, s, s + span, ox, oy, rfn, inCluster, deferred);
      s += span;
    }
  };

  const deferred = [];
  fan(main, 0, -Math.PI / 2, (3 * Math.PI) / 2, 0, 0, (d) => radius(d, ring), false, deferred);

  // Each cluster: its own full circle, centre pushed out past the main rings.
  const cring = ring * 0.6;
  const crad = (d) => (d === 0 ? 0 : Math.round(cring * (0.8 + (d - 1) * 0.9)));
  for (const c of deferred) {
    const depthOf = (id, d = 0) => Math.max(d, ...(kids.get(id) || []).map((k) => depthOf(k, d + 1)));
    const extent = crad(Math.min(depthOf(c.id), 12));
    const dist = c.parentR + extent + ring * 0.8;
    const cx = dist * Math.cos(c.a);
    const cy = dist * Math.sin(c.a);
    placed.delete(c.id);
    fan(c.id, 0, c.a + Math.PI / 2, c.a + Math.PI / 2 + 2 * Math.PI, cx, cy, crad, true, []);
  }

  // Inside each cluster, relax the tree positions with a small force simulation
  // over the real links (mesh + tree), so a mesh looks like a mesh.
  for (const c of deferred) {
    const members = [];
    const stack = [c.id];
    while (stack.length) {
      const id = stack.pop();
      members.push(id);
      for (const k of kids.get(id) || []) stack.push(k);
    }
    relax(pos, members, c.id, opts.links || [], kids, ring * 1.3);
  }

  for (const id of Object.keys(pos)) pos[id] = { x: Math.round(pos[id].x), y: Math.round(pos[id].y) };
  return pos;
}

// Lay out from `root` instead of the tree's own root: reverse the parent links
// on the path up from it (e.g. put the router in the middle, Internet beside it).
function reroot(nodes, root) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (!root || !byId.has(root)) return nodes;
  const flip = new Map([[root, null]]);
  let child = root;
  let p = byId.get(root).parent;
  while (p && byId.has(p) && !flip.has(p)) {
    flip.set(p, child);
    child = p;
    p = byId.get(p).parent;
  }
  return nodes.map((n) => (flip.has(n.id) ? { ...n, parent: flip.get(n.id) } : n));
}

// Deterministic force relaxation (fixed iterations, fixed order): springs along
// tree and mesh links, repulsion between every pair, the cluster root pinned.
function relax(pos, members, pin, links, kids, len) {
  const set = new Set(members);
  const springs = [];
  for (const id of members) for (const k of kids.get(id) || []) springs.push([id, k, 1]);
  for (const l of links) {
    if (set.has(l.a) && set.has(l.b)) springs.push([l.a, l.b, 0.03 + 0.07 * Math.min(l.lqi || 0, 255) / 255]); // weak: parent links shape it
  }
  const ids = members.slice();
  const n = ids.length;
  if (n < 3) return;
  const centre = { ...pos[pin] };
  const P = ids.map((id) => ({ ...pos[id] }));
  const index = new Map(ids.map((id, i) => [id, i]));
  const S = springs.map(([a, b, w]) => [index.get(a), index.get(b), w]);
  const rep = len * len * 1.6;
  for (let it = 0; it < 300; it++) {
    const F = P.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = P[i].x - P[j].x;
        let dy = P[i].y - P[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = (i - j) * 0.01 + 0.5; dy = 0.5; d2 = dx * dx + dy * dy; }
        const f = rep / d2;
        const d = Math.sqrt(d2);
        F[i].x += (dx / d) * f; F[i].y += (dy / d) * f;
        F[j].x -= (dx / d) * f; F[j].y -= (dy / d) * f;
      }
    }
    for (const [a, b, w] of S) {
      const dx = P[b].x - P[a].x;
      const dy = P[b].y - P[a].y;
      const d = Math.hypot(dx, dy) || 1;
      const f = w * (d - len) * 0.5;
      F[a].x += (dx / d) * f; F[a].y += (dy / d) * f;
      F[b].x -= (dx / d) * f; F[b].y -= (dy / d) * f;
    }
    const step = 14 * (1 - it / 300) + 0.5;
    for (let i = 0; i < n; i++) {
      if (ids[i] === pin) continue;
      // gentle pull to the cluster centre keeps it compact
      F[i].x += (centre.x - P[i].x) * 0.006;
      F[i].y += (centre.y - P[i].y) * 0.006;
      const m = Math.hypot(F[i].x, F[i].y) || 1;
      const s = Math.min(step, m);
      P[i].x += (F[i].x / m) * s;
      P[i].y += (F[i].y / m) * s;
    }
  }
  // Re-centre the relaxed cluster on the pinned root's original spot.
  ids.forEach((id, i) => { pos[id] = P[i]; });
  pos[pin] = centre;
}

// ---- src/card.js
// <network-map-card>: a live map of the LAN, the hubs on it, and the Zigbee and
// Thread networks they bridge to. Plain custom element, no framework.


const VERSION = '0.1.8';
const LAYER_LABEL = { ip: 'IP', hubs: 'Hubs', zigbee: 'Zigbee', thread: 'Thread', stale: 'Stale' };
const DEFAULT_LAYERS = ['ip', 'hubs', 'zigbee', 'thread'];
const SMALL = new Set(['zb-end', 'zb', 'zb-router', 'hub-child', 'matter', 'stale']);
const RADIUS = {
  internet: 18, router: 16, extender: 14, ha: 16, client: 9, hub: 12, stale: 7,
  'zb-coord': 13, 'zb-router': 8, 'zb-end': 6, zb: 6, 'thread-net': 13, 'thread-br': 9, matter: 7, 'hub-child': 6,
};
const KIND_TEXT = {
  internet: 'Internet', router: 'Router / mesh node', extender: 'Range extender', ha: 'Home Assistant host',
  client: 'LAN client', hub: 'Hub (IP unknown)', stale: 'DHCP lease only', 'zb-coord': 'Zigbee coordinator',
  'zb-router': 'Zigbee router', 'zb-end': 'Zigbee end device', zb: 'Zigbee device', 'thread-net': 'Thread network',
  'thread-br': 'Thread border router', matter: 'Matter device', 'hub-child': 'Hub device',
};
const SCAN_TIMEOUT_MS = 180000;
const REFRESH_MS = 300000;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const trunc = (s, n = 22) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

const CSS = `
:host { display:block; }
ha-card, .card { display:block; overflow:hidden; background:var(--ha-card-background, var(--card-background-color, #fff));
  border-radius:var(--ha-card-border-radius, 12px); color:var(--primary-text-color, #212121); }
.hdr { display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:10px 12px 6px; }
.title { font-size:16px; font-weight:500; margin-right:auto; }
.chip { font:inherit; font-size:12px; border:1px solid var(--divider-color, #ddd); background:transparent; color:inherit;
  border-radius:12px; padding:2px 9px; cursor:pointer; display:inline-flex; align-items:center; gap:5px; }
.chip .dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
.chip.off { opacity:.45; }
.chip:disabled { cursor:progress; opacity:.6; }
input.filter { font:inherit; font-size:12px; padding:3px 8px; border-radius:12px; width:110px;
  border:1px solid var(--divider-color, #ddd); background:transparent; color:inherit; }
.wrap { position:relative; touch-action:none; user-select:none; }
svg { width:100%; height:100%; display:block; cursor:grab; }
svg.panning { cursor:grabbing; }
.e { fill:none; stroke-width:1.2; }
.e.wired, .e.wan, .e.backhaul { stroke-width:2; }
.e.usb { stroke-width:2.5; }
.e.wireless { stroke-dasharray:5 3; }
.e.assumed, .e.unknown { stroke-dasharray:1.5 3.5; opacity:.6; }
.e.mesh { stroke-width:.8; opacity:.35; }
.e.hi { opacity:1; stroke-width:2.4; }
.e-lbl { font-size:var(--fs-e, 10px); fill:var(--secondary-text-color, #727272); }
.n { cursor:pointer; }
.n circle.body { stroke:var(--card-background-color, #fff); stroke-width:1.5; }
.n circle.ring { fill:none; stroke:var(--accent-color, #ff9800); stroke-width:2; stroke-dasharray:3 2; }
.n.sel circle.body { stroke:var(--primary-text-color, #000); stroke-width:3; }
.n.missing circle.body { opacity:.45; }
.n.dim { opacity:.12; }
.n text { font-size:var(--fs, 12px); fill:var(--primary-text-color, #212121); paint-order:stroke;
  stroke:var(--card-background-color, #fff); stroke-width:var(--sw, 3px); stroke-linejoin:round; pointer-events:none; }
.vp.far text.small { display:none; }
.vp.far .e-lbl { display:none; }
.panel { position:absolute; top:8px; right:8px; width:250px; max-height:calc(100% - 16px); overflow:auto; font-size:12px;
  background:var(--card-background-color, #fff); border:1px solid var(--divider-color, #ddd); border-radius:8px; padding:10px; box-shadow:0 2px 8px rgba(0,0,0,.15); }
.panel[hidden] { display:none; }
.wrap.narrow .panel { top:auto; bottom:8px; left:8px; right:8px; width:auto; max-height:45%; }
.panel h3 { margin:0 0 2px; font-size:14px; }
.panel .sub { color:var(--secondary-text-color, #727272); margin-bottom:6px; }
.panel table { border-collapse:collapse; width:100%; }
.panel td { padding:1px 4px 1px 0; vertical-align:top; }
.panel td:first-child { color:var(--secondary-text-color, #727272); white-space:nowrap; }
.panel .x { float:right; cursor:pointer; border:0; background:none; color:inherit; font-size:16px; }
.panel a { color:var(--primary-color, #03a9f4); }
.legend { display:flex; flex-wrap:wrap; gap:10px; padding:4px 12px 2px; font-size:11px; color:var(--secondary-text-color, #727272); }
.legend svg { width:28px; height:10px; vertical-align:middle; display:inline; cursor:default; }
.foot { padding:2px 12px 10px; font-size:11px; color:var(--secondary-text-color, #727272); }
`;

const COLORS = {
  ip: 'var(--nm-ip, var(--blue-color, #2196f3))',
  hubs: 'var(--nm-hubs, var(--teal-color, #009688))',
  zigbee: 'var(--nm-zigbee, var(--amber-color, #f5a623))',
  thread: 'var(--nm-thread, var(--purple-color, #9c27b0))',
  stale: 'var(--nm-stale, var(--disabled-color, #9e9e9e))',
};
const fillOf = (n) =>
  n.kind === 'internet' || n.kind === 'router' ? 'var(--primary-color, #03a9f4)'
    : n.kind === 'ha' ? 'var(--nm-ha, #18bcf2)'
      : COLORS[n.layer] || COLORS.ip;

class NetworkMapCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._extras = { configEntries: [], threadDatasets: [], threadRouters: [], z2mDevices: null, z2mMap: null, matterDiag: {} };
    this._routers = new Map();
    this._status = {};
    this._unsubs = [];
    this._view = { k: 1, tx: 0, ty: 0 };
    this._fitted = false;
    this._sel = null;
    this._filter = '';
  }

  static getStubConfig() {
    return {};
  }

  setConfig(config) {
    this._config = { title: 'Network', height: 520, z2m_base_topic: 'zigbee2mqtt', storage_key: 'default', ...(config || {}) };
    this._layers = new Set(this._config.layers || DEFAULT_LAYERS);
    this._key = `network-map-card:${this._config.storage_key}`;
    this._custom = this._load('pos') || {};
    const scan = this._load('zbmap');
    if (scan && scan.value) {
      this._extras.z2mMap = scan.value;
      this._scanAt = scan.at;
    }
    this._dom();
  }

  getCardSize() {
    return Math.ceil((this._config?.height || 520) / 50) + 2;
  }

  getGridOptions() {
    return { columns: 'full', rows: this.getCardSize(), min_rows: 6 };
  }

  set hass(hass) {
    const prev = this._hass;
    this._hass = hass;
    if (!this._config) return;
    if (!this._started) {
      this._started = true;
      this._start();
      this._rebuild();
      return;
    }
    if (!prev || prev.devices !== hass.devices || [...(this._tracked || [])].some((id) => prev.states[id] !== hass.states[id])) {
      this._schedule();
    }
  }

  get hass() {
    return this._hass;
  }

  connectedCallback() {
    if (this._config && this._hass && !this._started) {
      this._started = true;
      this._start();
      this._rebuild();
    }
  }

  disconnectedCallback() {
    for (const u of this._unsubs) {
      Promise.resolve(u).then((fn) => typeof fn === 'function' && fn()).catch(() => {});
    }
    this._unsubs = [];
    clearInterval(this._timer);
    this._started = false;
  }

  // ------------------------------------------------------------ data

  _schedule() {
    clearTimeout(this._deb);
    this._deb = setTimeout(() => this._rebuild(), 400);
  }

  async _ws(msg) {
    return this._hass.callWS(msg);
  }

  _sub(cb, msg) {
    const p = this._hass.connection.subscribeMessage(cb, msg);
    this._unsubs.push(p);
    return p;
  }

  async _start() {
    this._timer = setInterval(() => this._rebuild(), REFRESH_MS);
    const soft = async (layer, fn) => {
      try {
        await fn();
        delete this._status[layer];
      } catch (e) {
        this._status[layer] = (e && (e.message || e.code)) || String(e);
      }
      this._schedule();
    };
    soft('config entries', async () => {
      const entries = await this._ws({ type: 'config_entries/get' });
      this._extras.configEntries = entries.map((e) => ({ entry_id: e.entry_id, domain: e.domain, title: e.title }));
    });
    soft('thread', async () => {
      const res = await this._ws({ type: 'thread/list_datasets' });
      // Keep descriptive fields only; never TLVs or keys.
      this._extras.threadDatasets = (res.datasets || []).map((d) => ({
        dataset_id: d.dataset_id, network_name: d.network_name, extended_pan_id: d.extended_pan_id,
        channel: d.channel, pan_id: d.pan_id, preferred: d.preferred, source: d.source,
      }));
      await this._sub((ev) => {
        if (ev.type === 'router_discovered') this._routers.set(ev.key, ev.data);
        else if (ev.type === 'router_removed') this._routers.delete(ev.key);
        this._extras.threadRouters = [...this._routers.values()];
        this._schedule();
      }, { type: 'thread/discover_routers' });
    });
    const base = this._config.z2m_base_topic;
    soft('zigbee2mqtt', async () => {
      await this._sub((m) => {
        try {
          this._extras.z2mDevices = JSON.parse(m.payload);
          this._schedule();
        } catch (_) { /* ignore partial payloads */ }
      }, { type: 'mqtt/subscribe', topic: `${base}/bridge/devices` });
      await this._sub((m) => this._onNetworkmap(m), { type: 'mqtt/subscribe', topic: `${base}/bridge/response/networkmap` });
    });
    soft('matter', async () => {
      const matter = Object.values(this._hass.devices || {}).filter((d) => (d.identifiers || []).some((i) => i[0] === 'matter'));
      for (const d of matter) {
        try {
          this._extras.matterDiag[d.id] = await this._ws({ type: 'matter/node_diagnostics', device_id: d.id });
        } catch (_) { /* bridged or offline node */ }
      }
    });
  }

  _onNetworkmap(m) {
    let msg;
    try {
      msg = JSON.parse(m.payload);
    } catch (_) {
      return;
    }
    if (!this._scanning) return; // ignore other clients' scans and retained replies
    clearTimeout(this._scanTimer);
    this._scanning = false;
    const value = msg && msg.data && msg.data.value;
    if (msg.status === 'ok' && value && Array.isArray(value.links)) {
      this._extras.z2mMap = { nodes: value.nodes, links: value.links };
      this._scanAt = Date.now();
      this._save('zbmap', { at: this._scanAt, value: this._extras.z2mMap });
      delete this._status['zigbee scan'];
    } else {
      this._status['zigbee scan'] = (msg && msg.error) || 'unexpected reply';
    }
    this._rebuild();
  }

  async _scan() {
    if (this._scanning) return;
    this._scanning = true;
    this._paintHeader();
    this._scanTimer = setTimeout(() => {
      this._scanning = false;
      this._status['zigbee scan'] = 'timed out';
      this._rebuild();
    }, SCAN_TIMEOUT_MS);
    try {
      await this._hass.callService('mqtt', 'publish', {
        topic: `${this._config.z2m_base_topic}/bridge/request/networkmap`,
        payload: JSON.stringify({ type: 'raw', routes: false }),
      });
    } catch (e) {
      clearTimeout(this._scanTimer);
      this._scanning = false;
      this._status['zigbee scan'] = e.message || String(e);
      this._rebuild();
    }
  }

  _rebuild() {
    if (!this._hass || !this._config) return;
    const input = fromHass(this._hass, { ...this._extras, config: this._config });
    this._tracked = new Set(
      Object.entries(this._hass.states)
        .filter(([id, s]) => id.startsWith('sensor.') && s.attributes && (s.attributes.devices || s.attributes.leases || s.attributes.clients || s.attributes.bssid))
        .map(([id]) => id),
    );
    this._graph = buildGraph(input);
    this._byId = new Map(this._graph.nodes.map((n) => [n.id, n]));
    this._relayout();
    this._paintHeader();
    this._render();
    if (!this._userView) this._fit();
  }

  // Lay out only what's visible, so hidden layers don't leave gaps.
  _relayout() {
    const vis = this._visible();
    const nodes = this._graph.nodes.filter((n) => vis.has(n.id));
    const root = nodes.find((n) => n.kind === 'router');
    const links = this._graph.edges.filter((e) => e.style === 'mesh' && vis.has(e.a) && vis.has(e.b));
    this._auto = radialLayout(nodes, { root: root && root.id, links });
  }

  // ------------------------------------------------------------ storage

  _load(k) {
    try {
      return JSON.parse(localStorage.getItem(`${this._key}:${k}`) || 'null');
    } catch (_) {
      return null;
    }
  }

  _save(k, v) {
    try {
      localStorage.setItem(`${this._key}:${k}`, JSON.stringify(v));
    } catch (_) { /* quota or private mode */ }
  }

  // ------------------------------------------------------------ DOM

  _dom() {
    const h = this._config.height;
    this.shadowRoot.innerHTML = `<style>${CSS}</style>
      <ha-card class="card">
        <div class="hdr"></div>
        <div class="wrap" style="height:min(${Number(h) || 520}px, calc(100vh - 200px)); min-height:320px">
          <svg><g class="vp"><g class="edges"></g><g class="nodes"></g></g></svg>
          <div class="panel" hidden></div>
        </div>
        <div class="legend">${this._legend()}</div>
        <div class="foot"></div>
      </ha-card>`;
    this._svg = this.shadowRoot.querySelector('svg');
    this._vp = this.shadowRoot.querySelector('.vp');
    this._panel = this.shadowRoot.querySelector('.panel');
    this._wire();
  }

  _legend() {
    const line = (cls, color) =>
      `<svg viewBox="0 0 28 10"><line class="e ${cls}" x1="2" y1="5" x2="26" y2="5" stroke="${color}"/></svg>`;
    const ring = '<svg viewBox="0 0 28 10"><circle cx="14" cy="5" r="4" fill="none" stroke="var(--accent-color, #ff9800)" stroke-width="1.5" stroke-dasharray="2 1.5"/></svg>';
    return [
      `${line('wired', COLORS.ip)}wired`,
      `${line('wireless', COLORS.ip)}Wi-Fi`,
      `${line('radio', COLORS.zigbee)}radio link`,
      `${line('mesh', COLORS.zigbee)}mesh neighbour (click a node)`,
      `${line('assumed', COLORS.ip)}assumed`,
      `${ring}bridge between networks`,
    ].map((s) => `<span>${s}</span>`).join('');
  }

  _paintHeader() {
    const hdr = this.shadowRoot.querySelector('.hdr');
    if (!hdr) return;
    const chips = LAYERS.map(
      (l) => `<button class="chip ${this._layers.has(l) ? '' : 'off'}" data-layer="${l}"><span class="dot" style="background:${COLORS[l]}"></span>${LAYER_LABEL[l]}</button>`,
    ).join('');
    const hasZ2m = this._graph && this._graph.nodes.some((n) => n.kind === 'zb-coord' && n.id.startsWith('zb:'));
    const scanTitle = this._scanAt ? `Last scan ${new Date(this._scanAt).toLocaleString()}` : 'Ask Zigbee2MQTT for the real mesh (takes a while)';
    const focused = this.shadowRoot.activeElement && this.shadowRoot.activeElement.classList.contains('filter');
    if (focused) return; // don't clobber the filter box while typing
    hdr.innerHTML = `<span class="title">${esc(this._config.title)}</span>${chips}
      <input class="filter" placeholder="Filter" value="${esc(this._filter)}">
      ${hasZ2m ? `<button class="chip" data-act="scan" title="${esc(scanTitle)}" ${this._scanning ? 'disabled' : ''}>${this._scanning ? 'Scanning…' : 'Scan Zigbee'}</button>` : ''}
      <button class="chip" data-act="fit" title="Fit to view">Fit</button>
      <button class="chip" data-act="reset" title="Forget dragged positions">Reset</button>`;
    const foot = this.shadowRoot.querySelector('.foot');
    const counts = this._graph ? this._counts() : '';
    const issues = Object.entries(this._status).map(([k, v]) => `${k}: ${v}`);
    const notes = (this._graph && this._graph.notes) || [];
    foot.textContent = [counts, ...issues, ...notes].filter(Boolean).join(' · ');
  }

  _counts() {
    const c = {};
    for (const n of this._graph.nodes) c[n.layer] = (c[n.layer] || 0) + 1;
    return LAYERS.filter((l) => c[l]).map((l) => `${LAYER_LABEL[l]} ${c[l]}`).join(' · ');
  }

  _visible() {
    const show = new Set();
    for (const n of this._graph.nodes) {
      if (!this._layers.has(n.layer) && n.kind !== 'internet') continue;
      // hide a node whose ancestor is hidden
      let p = n.parent;
      let ok = true;
      const guard = new Set();
      while (p && !guard.has(p)) {
        guard.add(p);
        const pn = this._byId.get(p);
        if (!pn) break;
        if (!this._layers.has(pn.layer) && pn.kind !== 'internet') {
          ok = false;
          break;
        }
        p = pn.parent;
      }
      if (ok) show.add(n.id);
    }
    return show;
  }

  _pos(id) {
    return this._custom[id] || this._auto[id] || { x: 0, y: 0 };
  }

  _render() {
    if (!this._graph) return;
    const vis = this._visible();
    this._vis = vis;
    const f = this._filter.trim().toLowerCase();
    const match = (n) => !f || [n.label, n.ip, n.mac, n.sub, ...Object.values(n.names || {})].some((v) => v && String(v).toLowerCase().includes(f));
    const selEdges = new Set();
    let edges = '';
    let labels = '';
    for (const e of this._graph.edges) {
      if (!vis.has(e.a) || !vis.has(e.b) || !this._layers.has(e.layer)) continue;
      // Mesh neighbour links only for the selected node; all of them at once is a hairball.
      if (e.style === 'mesh' && !(this._sel && (e.a === this._sel || e.b === this._sel))) continue;
      const a = this._pos(e.a);
      const b = this._pos(e.b);
      const hi = this._sel && (e.a === this._sel || e.b === this._sel);
      if (hi) {
        selEdges.add(e.a);
        selEdges.add(e.b);
      }
      const op = e.style === 'mesh' && e.lqi != null ? ` style="opacity:${hi ? 1 : (0.15 + Math.min(e.lqi, 255) / 255 * 0.5).toFixed(2)}"` : '';
      edges += `<line class="e ${e.style}${hi ? ' hi' : ''}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="${COLORS[e.layer] || COLORS.ip}"${op}/>`;
      if (e.label && e.tree && e.layer !== 'zigbee') {
        labels += `<text class="e-lbl" x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 3}" text-anchor="middle">${esc(e.label)}</text>`;
      }
    }
    let nodes = '';
    for (const n of this._graph.nodes) {
      if (!vis.has(n.id)) continue;
      const p = this._pos(n.id);
      const r = RADIUS[n.kind] || 8;
      const dim = f && !match(n);
      const cls = ['n', n.id === this._sel ? 'sel' : '', n.missing || n.orphan ? 'missing' : '', dim ? 'dim' : ''].join(' ');
      const small = SMALL.has(n.kind) ? 'small' : '';
      nodes += `<g class="${cls}" data-id="${esc(n.id)}" transform="translate(${p.x},${p.y})">
        ${n.bridge ? `<circle class="ring" r="${r + 4}"/>` : ''}
        <circle class="body" r="${r}" fill="${fillOf(n)}"/>
        <title>${esc(n.label)}${n.ip ? ` · ${esc(n.ip)}` : ''}</title>
        ${this._label(n, p, r, small)}</g>`;
    }
    this._vp.querySelector('.edges').innerHTML = edges + labels;
    this._vp.querySelector('.nodes').innerHTML = nodes;
    this._applyView();
    this._paintPanel();
  }

  // Label on the side facing away from the centre, so neighbours' labels fan out.
  _label(n, p, r, cls) {
    const len = Math.hypot(p.x, p.y);
    const t = esc(trunc(n.label));
    if (len < 1) return `<text class="${cls}" y="${r + 3}" dominant-baseline="hanging" text-anchor="middle">${t}</text>`;
    const cx = p.x / len;
    const cy = p.y / len;
    if (Math.abs(cx) < 0.35) {
      return cy > 0
        ? `<text class="${cls}" y="${r + 3}" dominant-baseline="hanging" text-anchor="middle">${t}</text>`
        : `<text class="${cls}" y="${-r - 3}" text-anchor="middle">${t}</text>`;
    }
    const anchor = cx > 0 ? 'start' : 'end';
    return `<text class="${cls}" x="${cx * (r + 4)}" y="${cy * (r + 4)}" dominant-baseline="middle" text-anchor="${anchor}">${t}</text>`;
  }

  // Glide the view so this node sits in the middle (zoom unchanged).
  _centre(id) {
    const rect = this._svg.getBoundingClientRect();
    const p = this._pos(id);
    const from = { ...this._view };
    const narrow = rect.width < 600;
    const open = !this._panel.hidden;
    const freeW = rect.width - (open && !narrow ? this._panel.offsetWidth + 16 : 0);
    const freeH = rect.height - (open && narrow ? this._panel.offsetHeight + 16 : 0);
    const k = Math.max(from.k, 1.3); // close enough that small labels show
    const to = { k, tx: freeW / 2 - p.x * k, ty: freeH / 2 - p.y * k };
    this._userView = true;
    cancelAnimationFrame(this._glide);
    const t0 = performance.now();
    const step = (t) => {
      const u = Math.min(1, (t - t0) / 350);
      const e = 1 - (1 - u) ** 3;
      this._view = { k: from.k + (to.k - from.k) * e, tx: from.tx + (to.tx - from.tx) * e, ty: from.ty + (to.ty - from.ty) * e };
      this._applyView();
      if (u < 1) this._glide = requestAnimationFrame(step);
    };
    this._glide = requestAnimationFrame(step);
  }

  _applyView() {
    const { k, tx, ty } = this._view;
    this._vp.setAttribute('transform', `translate(${tx},${ty}) scale(${k})`);
    // Keep text the same size on screen whatever the zoom.
    this._vp.style.setProperty('--fs', `${12 / k}px`);
    this._vp.style.setProperty('--fs-e', `${10 / k}px`);
    this._vp.style.setProperty('--sw', `${3 / k}px`);
    this._vp.classList.toggle('far', k < 1.15);
  }

  _fit() {
    const rect = this._svg.getBoundingClientRect();
    if (!rect.width || !this._vis || !this._vis.size) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of this._vis) {
      const p = this._pos(id);
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    // Labels are a fixed screen size, so pad in screen pixels (wider sideways for text).
    const px = Math.min(130, rect.width * 0.2);
    const py = 30;
    const k = Math.min((rect.width - 2 * px) / Math.max(x1 - x0, 1), (rect.height - 2 * py) / Math.max(y1 - y0, 1), 2);
    this._view = { k, tx: rect.width / 2 - ((x0 + x1) / 2) * k, ty: rect.height / 2 - ((y0 + y1) / 2) * k };
    this._fitted = true;
    this._applyView();
  }

  _paintPanel() {
    const n = this._sel && this._byId.get(this._sel);
    if (!n) {
      this._panel.hidden = true;
      return;
    }
    const rows = [];
    const row = (k, v) => v != null && v !== '' && rows.push(`<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`);
    row('Type', KIND_TEXT[n.kind] || n.kind);
    row('IP', n.ip);
    row('MAC', n.mac);
    row('IEEE', n.ieee);
    const l = n.link || {};
    if (l.type && !['assumed', 'unknown'].includes(l.type)) {
      row('Link', [l.type, l.band, l.rssi != null ? `${l.rssi} dBm` : null, l.mbps ? `${l.mbps} Mbps` : null, l.lqi != null ? `LQI ${l.lqi}` : null].filter(Boolean).join(' · '));
    }
    if (l.type === 'assumed') row('Link', 'assumed (no scan data)');
    const parent = n.parent && this._byId.get(n.parent);
    row('Connected to', parent && parent.label);
    const names = n.names || {};
    row('HA name', names.registry);
    row('Router calls it', names.router);
    row('Extender calls it', names.extender);
    row('DHCP hostname', names.lease);
    for (const p of n.proxies || []) row('Router sees', `${p.name || '?'} ${p.mac}${p.ip ? ` (${p.ip})` : ''}`);
    for (const t of n.threadBr || []) row('Thread BR', [t.network, t.vendor, t.model].filter(Boolean).join(' · '));
    if (n.hub) row('Hub', 'devices connect through it');
    if (n.bridge) row('Bridge', 'spans more than one network');
    if (n.matter) row('Matter', 'yes');
    if (n.missing) row('Scan', 'not in the last Zigbee scan');
    if (n.orphan) row('Zigbee2MQTT', 'not in its device list: a stale HA device?');
    if (n.assumed) row('Network', 'assumed: no Matter diagnostics');
    if (n.expires) row('Lease expires', new Date(n.expires).toLocaleString());
    const mesh = this._graph.edges.filter((e) => e.style === 'mesh' && (e.a === n.id || e.b === n.id));
    if (mesh.length) {
      const top = mesh
        .map((e) => ({ other: this._byId.get(e.a === n.id ? e.b : e.a), lqi: e.lqi }))
        .sort((a, b) => b.lqi - a.lqi)
        .slice(0, 6)
        .map((x) => `${x.other ? x.other.label : '?'} (${x.lqi})`)
        .join(', ');
      row('Neighbours', top);
    }
    const link = n.device_id ? `<p><a href="/config/devices/device/${esc(n.device_id)}" data-nav>Open device</a></p>` : '';
    this._panel.innerHTML = `<button class="x" title="Close">×</button><h3>${esc(n.label)}</h3>
      <div class="sub">${esc(n.sub || '')}</div><table>${rows.join('')}</table>${link}`;
    this._panel.hidden = false;
  }

  // ------------------------------------------------------------ input

  _wire() {
    const root = this.shadowRoot;
    root.addEventListener('click', (ev) => {
      const t = ev.target;
      const layer = t.closest && t.closest('[data-layer]');
      if (layer) {
        const l = layer.dataset.layer;
        if (this._layers.has(l)) this._layers.delete(l);
        else this._layers.add(l);
        this._relayout();
        this._paintHeader();
        this._render();
        return;
      }
      const act = t.closest && t.closest('[data-act]');
      if (act) {
        const a = act.dataset.act;
        if (a === 'scan') this._scan();
        if (a === 'fit') {
          this._userView = false;
          this._fit();
        }
        if (a === 'reset') {
          this._custom = {};
          this._save('pos', {});
          this._render();
          this._fit();
        }
        return;
      }
      if (t.classList && t.classList.contains('x')) {
        this._sel = null;
        this._render();
        return;
      }
      const nav = t.closest && t.closest('a[data-nav]');
      if (nav) {
        ev.preventDefault();
        history.pushState(null, '', nav.getAttribute('href'));
        window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
      }
    });
    root.addEventListener('input', (ev) => {
      if (ev.target.classList.contains('filter')) {
        this._filter = ev.target.value;
        this._render();
      }
    });

    const svg = this._svg;
    let drag = null;
    const world = (ev) => {
      const r = svg.getBoundingClientRect();
      const { k, tx, ty } = this._view;
      return { x: (ev.clientX - r.left - tx) / k, y: (ev.clientY - r.top - ty) / k };
    };
    svg.addEventListener('pointerdown', (ev) => {
      const g = ev.target.closest && ev.target.closest('[data-id]');
      drag = { id: g ? g.dataset.id : null, sx: ev.clientX, sy: ev.clientY, moved: false, view: { ...this._view } };
      svg.setPointerCapture(ev.pointerId);
      if (!g) svg.classList.add('panning');
    });
    svg.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.sx;
      const dy = ev.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (drag.id) {
        this._custom[drag.id] = world(ev);
        if (!this._raf) {
          this._raf = requestAnimationFrame(() => {
            this._raf = null;
            this._render();
          });
        }
      } else {
        this._userView = true;
        this._view = { ...drag.view, tx: drag.view.tx + dx, ty: drag.view.ty + dy };
        this._applyView();
      }
    });
    const end = () => {
      if (!drag) return;
      svg.classList.remove('panning');
      if (drag.id && drag.moved) this._save('pos', this._custom);
      else if (!drag.moved) {
        this._sel = drag.id && drag.id !== this._sel ? drag.id : null;
        this._render();
        if (this._sel) this._centre(this._sel);
      }
      drag = null;
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        this._userView = true;
        const r = svg.getBoundingClientRect();
        const mx = ev.clientX - r.left;
        const my = ev.clientY - r.top;
        const { k, tx, ty } = this._view;
        const nk = Math.max(0.15, Math.min(6, k * Math.exp(-ev.deltaY * 0.0015)));
        this._view = { k: nk, tx: mx - ((mx - tx) * nk) / k, ty: my - ((my - ty) * nk) / k };
        this._applyView();
      },
      { passive: false },
    );
    new ResizeObserver(() => {
      this.shadowRoot.querySelector('.wrap').classList.toggle('narrow', svg.getBoundingClientRect().width < 600);
      if (!this._userView) this._fit();
    }).observe(svg);
  }
}

if (!customElements.get('network-map-card')) {
  customElements.define('network-map-card', NetworkMapCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: 'network-map-card',
    name: 'Network map',
    description: 'Live map of the LAN, hubs, Zigbee and Thread, showing where they bridge.',
  });
  console.info(`%c network-map-card ${VERSION} `, 'background:#03a9f4;color:#fff;border-radius:3px');
}

})();
