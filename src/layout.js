// Deterministic radial layout. The root sits in the middle, each depth is a
// ring, and every subtree gets an arc in proportion to its (damped) size.
// Cluster roots (the Zigbee coordinator) get a full circle of their own,
// pushed out from their parent, so a deep mesh doesn't collapse into a spike.
// Same graph in, same positions out, so nodes don't jump on each refresh.

const KIND_ORDER = ['router', 'extender', 'ha', 'client', 'hub', 'thread-br', 'stale', 'zb-coord', 'thread-net'];

// Big fan-outs (a 60-device star) would otherwise take most of the circle.
const DAMP = 0.6;
const CLUSTER_WEIGHT = 3;

export function radius(depth, ring = 120) {
  // Roomier inner rings (many LAN clients), tighter outer ones.
  return depth === 0 ? 0 : Math.round(ring * 1.6 * depth ** 0.75);
}

export function radialLayout(nodes, opts = {}) {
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
