// Deterministic radial tree layout: the root sits in the middle, each depth is
// a ring, and every subtree gets an arc in proportion to its leaf count.
// Same graph in, same positions out, so nodes don't jump on each refresh.

const KIND_ORDER = ['router', 'extender', 'ha', 'client', 'hub', 'thread-br', 'stale', 'zb-coord', 'thread-net'];

export function radius(depth, ring = 120) {
  // Roomier inner rings (many LAN clients), tighter outer ones.
  return depth === 0 ? 0 : Math.round(ring * 1.6 * depth ** 0.75);
}

// Big fan-outs (a 60-device Zigbee star) would otherwise take most of the circle.
const DAMP = 0.6;

export function radialLayout(nodes, opts = {}) {
  const ring = opts.ring || 120;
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
    const n = byId.get(id);
    const k = KIND_ORDER.indexOf(n.kind);
    return k < 0 ? KIND_ORDER.length : k;
  };
  for (const list of kids.values()) {
    list.sort((a, b) => rank(a) - rank(b) || String(byId.get(a).label).localeCompare(String(byId.get(b).label)) || (a < b ? -1 : 1));
  }

  const weight = new Map();
  const visiting = new Set();
  const w = (id) => {
    if (weight.has(id)) return weight.get(id);
    if (visiting.has(id)) return 1; // cycle guard
    visiting.add(id);
    const k = kids.get(id) || [];
    const v = k.length ? Math.max(1, k.reduce((s, c) => s + w(c), 0) ** DAMP) : 1;
    visiting.delete(id);
    weight.set(id, v);
    return v;
  };

  const pos = {};
  const placed = new Set();
  const place = (id, depth, a0, a1) => {
    if (placed.has(id)) return;
    placed.add(id);
    const a = (a0 + a1) / 2;
    const r = radius(depth, ring);
    pos[id] = { x: Math.round(r * Math.cos(a)), y: Math.round(r * Math.sin(a)) };
    const k = kids.get(id) || [];
    const tot = k.reduce((s, c) => s + w(c), 0) || 1;
    let s = a0;
    for (const c of k) {
      const span = ((a1 - a0) * w(c)) / tot;
      place(c, depth + 1, s, s + span);
      s += span;
    }
  };

  // One root in the middle; any other roots go round it as if they were its children.
  const [main, ...rest] = roots;
  if (main === undefined) return pos;
  if (rest.length) {
    const all = (kids.get(main) || []).concat(rest);
    kids.set(main, all);
    weight.clear();
  }
  place(main, 0, -Math.PI / 2, (3 * Math.PI) / 2);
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
