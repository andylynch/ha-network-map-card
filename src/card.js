// <network-map-card>: a live map of the LAN, the hubs on it, and the Zigbee and
// Thread networks they bridge to. Plain custom element, no framework.
import { LAYERS, fromHass, buildGraph } from './model.js';
import { radialLayout } from './layout.js';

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
