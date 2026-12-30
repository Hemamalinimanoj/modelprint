// printTimeEstimator.js — Qube3D reference print-time estimator (v1.0)
// Pure ES module, no dependencies. Runs in a browser Web Worker or in Node 18+.
//
// Pipeline: parse mesh -> slice into layers -> per-layer path lengths by role
//           -> motion-planner time (trapezoids + jerk junctions, as in Bambu Studio)
//           -> min-layer-time slowdown -> calibration (alpha * t + beta).
//
// All lengths mm, speeds mm/s, accelerations mm/s^2, times s, mass g.

// ---------------------------------------------------------------------------
// 1. Default profiles (values taken from Bambu Studio's BBL system profiles)
// ---------------------------------------------------------------------------
export const PRINTERS = {
  'X1C/P1S': { maxAccel: 20000, maxTravelAccel: 9000, maxSpeed: 500, jerk: 9,
               bed: [256, 256], maxHeight: 250, defaultAccel: 10000, travelSpeed: 500 },
  'A1':      { maxAccel: 12000, maxTravelAccel: 9000, maxSpeed: 500, jerk: 9,
               bed: [256, 256], maxHeight: 256, defaultAccel: 6000, travelSpeed: 700 },
};

// Bambu "0.12mm Fine", "0.20mm Standard", "0.28mm Extra Draft"
export const QUALITIES = {
  '0.12': { layerHeight: 0.12, firstLayerHeight: 0.2, walls: 2, topLayers: 5, bottomLayers: 5, topThickness: 0.6,
            speed: { outer: 200, inner: 350, sparse: 430, solid: 350, top: 200, bridge: 50, firstWall: 50, firstInfill: 105 } },
  '0.20': { layerHeight: 0.20, firstLayerHeight: 0.2, walls: 2, topLayers: 5, bottomLayers: 3, topThickness: 1.0,
            speed: { outer: 200, inner: 300, sparse: 270, solid: 250, top: 200, bridge: 50, firstWall: 50, firstInfill: 105 } },
  '0.28': { layerHeight: 0.28, firstLayerHeight: 0.2, walls: 2, topLayers: 4, bottomLayers: 3, topThickness: 1.0,
            speed: { outer: 200, inner: 200, sparse: 200, solid: 200, top: 200, bridge: 50, firstWall: 50, firstInfill: 105 } },
};
const COMMON = {
  width: { outer: 0.42, inner: 0.45, sparse: 0.45, solid: 0.42, top: 0.42, first: 0.5, bridge: 0.4 },
  minSparseArea: 15,     // mm2; smaller infill islands are printed solid (Bambu minimum_sparse_infill_area)
  accel: { outer: 5000, top: 2000, first: 500 },   // others use printer.defaultAccel
};

// density g/cm3, mvs = max volumetric speed mm3/s, slowLayer = min layer time s, minSpeed mm/s
export const MATERIALS = {
  PLA:  { density: 1.26, mvs: 21, slowLayer: 4,  minSpeed: 20 },  // Bambu PLA Basic
  'PLA-CF': { density: 1.22, mvs: 15, slowLayer: 8, minSpeed: 20 },  // Bambu PLA-CF (assumed; calibrate vs Bambu Studio)
  PETG: { density: 1.25, mvs: 15, slowLayer: 12, minSpeed: 10 },  // Bambu PETG Basic
  ABS:  { density: 1.04, mvs: 16, slowLayer: 12,  minSpeed: 20 },  // Generic ABS
  TPU:  { density: 1.24, mvs: 3.2, slowLayer: 8, minSpeed: 10 },  // Generic TPU
};

// Calibration: final = alpha * modelSeconds + beta
export const DEFAULT_CALIBRATION = { alpha: 1.0, beta: 0, layerOverhead: 0.2, travelOverhead: 0.13, holeFactor: 0.55 };
// layerOverhead: z move + retract per layer; travelOverhead: retract + z-hop + short travel per path start

// ---------------------------------------------------------------------------
// 2. Mesh parsing
// ---------------------------------------------------------------------------
/** Parse binary or ASCII STL. Returns Float32Array with 9 floats per triangle. */
export function parseSTL(input) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + n * 50 === u8.byteLength) {
      const out = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) {
        const o = 84 + i * 50 + 12;               // skip stored normal
        for (let k = 0; k < 9; k++) out[i * 9 + k] = dv.getFloat32(o + k * 4, true);
      }
      return out;
    }
  }
  const text = new TextDecoder().decode(u8);
  const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
  const v = [];
  let m;
  while ((m = re.exec(text))) v.push(+m[1], +m[2], +m[3]);
  return new Float32Array(v.slice(0, v.length - (v.length % 9)));
}

/** Parse OBJ (v / f lines, polygons fan-triangulated, negative indices supported). */
export function parseOBJ(text) {
  const verts = [], out = [];
  for (const line of text.split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'v') verts.push([+p[1], +p[2], +p[3]]);
    else if (p[0] === 'f') {
      const idx = p.slice(1).map(s => { const i = parseInt(s.split('/')[0], 10); return i < 0 ? verts.length + i : i - 1; });
      for (let k = 1; k + 1 < idx.length; k++)
        for (const j of [idx[0], idx[k], idx[k + 1]]) out.push(...verts[j]);
    }
  }
  return new Float32Array(out);
}

/** Volume (signed tetra sum), surface area, bbox; moves the mesh so min corner = (0,0,0). */
export function prepareMesh(tris) {
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3)
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], tris[i + k]); max[k] = Math.max(max[k], tris[i + k]); }
  const t = new Float64Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) for (let k = 0; k < 3; k++) t[i + k] = tris[i + k] - min[k];
  let vol = 0, area = 0;
  for (let i = 0; i < t.length; i += 9) {
    const ax = t[i], ay = t[i + 1], az = t[i + 2], bx = t[i + 3], by = t[i + 4], bz = t[i + 5], cx = t[i + 6], cy = t[i + 7], cz = t[i + 8];
    vol += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    area += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { tris: vol < 0 ? flipWinding(t) : t, volume: Math.abs(vol), area, size };
}
function flipWinding(t) {
  for (let i = 0; i < t.length; i += 9) for (let k = 0; k < 3; k++) { const a = t[i + 3 + k]; t[i + 3 + k] = t[i + 6 + k]; t[i + 6 + k] = a; }
  return t;
}

// ---------------------------------------------------------------------------
// 3. Slicing: triangle/plane intersection -> oriented closed loops
// ---------------------------------------------------------------------------
function* sliceLayers(tris, zs) {
  const n = tris.length / 9;
  const zmin = new Float64Array(n), zmax = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 9;
    zmin[i] = Math.min(tris[o + 2], tris[o + 5], tris[o + 8]);
    zmax[i] = Math.max(tris[o + 2], tris[o + 5], tris[o + 8]);
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => zmin[a] - zmin[b]);
  let next = 0, active = [];
  for (const z of zs) {
    while (next < n && zmin[order[next]] <= z) active.push(order[next++]);
    active = active.filter(i => zmax[i] > z);
    yield chainLoops(intersect(tris, active, z));
  }
}

function edgePoint(tris, oa, ob, z) {
  // canonical order so that both triangles sharing the edge compute identical points
  let a = oa, b = ob;
  if (tris[a] > tris[b] || (tris[a] === tris[b] && tris[a + 1] > tris[b + 1])) { a = ob; b = oa; }
  const t = (z - tris[a + 2]) / (tris[b + 2] - tris[a + 2]);
  return [tris[a] + t * (tris[b] - tris[a]), tris[a + 1] + t * (tris[b + 1] - tris[a + 1])];
}

function intersect(tris, active, z) {
  const segs = [];
  for (const i of active) {
    const o = i * 9, vs = [o, o + 3, o + 6];
    const up = vs.map(v => tris[v + 2] > z);
    const pts = [];
    for (let e = 0; e < 3; e++) {
      const a = vs[e], b = vs[(e + 1) % 3];
      if (up[e] !== up[(e + 1) % 3]) pts.push(edgePoint(tris, a, b, z));
    }
    if (pts.length !== 2) continue;
    // orient so material is on the left: direction = z x n
    const ux = tris[o + 3] - tris[o], uy = tris[o + 4] - tris[o + 1], uz = tris[o + 5] - tris[o + 2];
    const vx = tris[o + 6] - tris[o], vy = tris[o + 7] - tris[o + 1], vz = tris[o + 8] - tris[o + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz;
    let [p, q] = pts;
    if ((q[0] - p[0]) * -ny + (q[1] - p[1]) * nx < 0) [p, q] = [q, p];
    segs.push(p, q);
  }
  return segs;
}

const key = p => Math.round(p[0] * 1e4) + ',' + Math.round(p[1] * 1e4);

function chainLoops(segs) {
  // Undirected walk (robust to sliver triangles whose orientation is unreliable);
  // each finished loop is then oriented by a length-weighted vote of its segments.
  const m = segs.length / 2, inc = new Map(), used = new Uint8Array(m), loops = [];
  const addInc = (k, i) => { const l = inc.get(k); if (l) l.push(i); else inc.set(k, [i]); };
  for (let i = 0; i < m; i++) {
    const p = segs[2 * i], q = segs[2 * i + 1];
    if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) < 1e-9) { used[i] = 1; continue; }
    addInc(key(p), i); addInc(key(q), i);
  }
  for (let s = 0; s < m; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const startKey = key(segs[2 * s]), pts = [segs[2 * s]];
    let cur = segs[2 * s + 1], vote = Math.hypot(cur[0] - pts[0][0], cur[1] - pts[0][1]);
    for (let guard = 0; guard < m; guard++) {
      const ck = key(cur);
      if (ck === startKey) break;
      pts.push(cur);
      const cand = (inc.get(ck) || []).find(i => !used[i]);
      if (cand === undefined) { pts.open = true; break; }  // open chain (mesh hole): closed implicitly
      used[cand] = 1;
      const p = segs[2 * cand], q = segs[2 * cand + 1], fwd = key(p) === ck;
      const nxt = fwd ? q : p;
      vote += (fwd ? 1 : -1) * Math.hypot(nxt[0] - cur[0], nxt[1] - cur[1]);
      cur = nxt;
    }
    if (pts.length >= 3) { const l = cleanLoop(pts); if (pts.open) l.open = true; loops.push(vote < 0 ? l.reverse() : l); }
  }
  return loops.filter(l => l.length >= 3);
}

function cleanLoop(pts) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-4) out.push(p);
  }
  return out;
}

/** Perimeter P, signed area A (CCW +), corner factor C = sum tan(turn/2). */
function loopMetrics(pts) {
  const n = pts.length;
  let P = 0, A = 0, C = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
    P += Math.hypot(c[0] - b[0], c[1] - b[1]);
    A += b[0] * c[1] - c[0] * b[1];
    const t1 = Math.atan2(b[1] - a[1], b[0] - a[0]), t2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
    let th = t2 - t1;
    while (th > Math.PI) th -= 2 * Math.PI;
    while (th < -Math.PI) th += 2 * Math.PI;
    th = Math.max(-2.97, Math.min(2.97, th));   // clamp ~170 deg
    C += Math.tan(th / 2);
  }
  return { P, A: A / 2, C };
}
// Inward (towards material) offset by d of a loop with sharp corners:
const offP = (m, d) => m.P - 2 * d * m.C;
const offA = (m, d) => m.A - m.P * d + m.C * d * d;

// ---------------------------------------------------------------------------
// 4. Motion planner (mirrors Bambu Studio GCodeProcessor: trapezoids + jerk junctions)
// ---------------------------------------------------------------------------
/** Time for one move of length L, entry v0, exit v1, cruise v, acceleration a. */
export function trapezoidTime(L, v, a, v0, v1) {
  if (L <= 0) return 0;
  const da = Math.max(0, (v * v - v0 * v0) / (2 * a)), dd = Math.max(0, (v * v - v1 * v1) / (2 * a));
  if (da + dd <= L) return (v - v0) / a + (L - da - dd) / v + (v - v1) / a;
  const vp = Math.sqrt(Math.max(v0 * v0, v1 * v1, (2 * a * L + v0 * v0 + v1 * v1) / 2));
  return (vp - v0) / a + (vp - v1) / a;
}

/** Junction speed between unit directions u1 -> u2 (Bambu jerk model). */
function junctionSpeed(u1, u2, v, jerk) {
  const safe = Math.min(v, jerk);
  const m = Math.max(Math.abs(u2[0] - u1[0]), Math.abs(u2[1] - u1[1]));
  let vj = m > 1e-9 ? jerk / m : Infinity;
  if (safe > 0.99 * vj) vj = safe;                 // "not coasting" rule
  return Math.min(vj, v);
}

/** Time to print a closed polyline at cruise v / accel a, starting and ending at the safe speed. */
function loopTime(pts, v, a, jerk) {
  const n = pts.length, L = new Float64Array(n), U = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    L[i] = Math.hypot(q[0] - p[0], q[1] - p[1]);
    U[i] = [(q[0] - p[0]) / L[i], (q[1] - p[1]) / L[i]];
  }
  const safe = Math.min(v, jerk), vin = new Float64Array(n + 1);
  vin[0] = safe; vin[n] = safe;
  for (let i = 1; i < n; i++) vin[i] = junctionSpeed(U[i - 1], U[i], v, jerk);
  for (let i = 1; i <= n; i++) vin[i] = Math.min(vin[i], Math.sqrt(vin[i - 1] ** 2 + 2 * a * L[i - 1]));   // forward
  for (let i = n - 1; i >= 0; i--) vin[i] = Math.min(vin[i], Math.sqrt(vin[i + 1] ** 2 + 2 * a * L[i]));   // reverse
  let t = 0;
  for (let i = 0; i < n; i++) t += trapezoidTime(L[i], v, a, vin[i], vin[i + 1]);
  return t;
}

// ---------------------------------------------------------------------------
// 5. Layer occupancy bitmaps (for top / bottom / bridge classification)
// ---------------------------------------------------------------------------
function makeGrid(size) {
  const cs = Math.max(Math.max(size[0], size[1]) / 256, 0.1);
  const nx = Math.ceil(size[0] / cs) + 2, ny = Math.ceil(size[1] / cs) + 2;
  return { cs, nx, ny, x0: -cs, y0: -cs, words: Math.ceil(nx * ny / 32) };
}

function rasterize(loops, g) {
  const rows = Array.from({ length: g.ny }, () => []);
  for (const pts of loops) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const p = pts[i], q = pts[(i + 1) % n];
      if (p[1] === q[1]) continue;
      const ylo = Math.min(p[1], q[1]), yhi = Math.max(p[1], q[1]);
      const r0 = Math.max(0, Math.ceil((ylo - g.y0) / g.cs - 0.5)), r1 = Math.min(g.ny - 1, Math.floor((yhi - g.y0) / g.cs - 0.5));
      for (let r = r0; r <= r1; r++) {
        const y = g.y0 + (r + 0.5) * g.cs;
        if (y < ylo || y >= yhi) continue;
        rows[r].push(p[0] + (y - p[1]) * (q[0] - p[0]) / (q[1] - p[1]));
      }
    }
  }
  const bits = new Uint32Array(g.words);
  for (let r = 0; r < g.ny; r++) {
    const xs = rows[r].sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - g.x0) / g.cs - 0.5)), c1 = Math.min(g.nx - 1, Math.floor((xs[k + 1] - g.x0) / g.cs - 0.5));
      for (let c = c0; c <= c1; c++) { const id = r * g.nx + c; bits[id >>> 5] |= 1 << (id & 31); }
    }
  }
  return bits;
}

/** Chamfer (3-4) distance map: D[id] ~ 3 * distance-to-outside in cells (0 = empty cell). */
function distanceMap(bits, g) {
  const { nx, ny } = g, D = new Uint16Array(nx * ny), INF = 65000;
  for (let id = 0; id < nx * ny; id++) D[id] = (bits[id >>> 5] >>> (id & 31)) & 1 ? INF : 0;
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const id = y * nx + x; if (!D[id]) continue;
    let d = D[id];
    if (x > 0) d = Math.min(d, D[id - 1] + 3);
    if (y > 0) { d = Math.min(d, D[id - nx] + 3); if (x > 0) d = Math.min(d, D[id - nx - 1] + 4); if (x < nx - 1) d = Math.min(d, D[id - nx + 1] + 4); }
    D[id] = d;
  }
  for (let y = ny - 1; y >= 0; y--) for (let x = nx - 1; x >= 0; x--) {
    const id = y * nx + x; if (!D[id]) continue;
    let d = D[id];
    if (x < nx - 1) d = Math.min(d, D[id + 1] + 3);
    if (y < ny - 1) { d = Math.min(d, D[id + nx] + 3); if (x < nx - 1) d = Math.min(d, D[id + nx + 1] + 4); if (x > 0) d = Math.min(d, D[id + nx - 1] + 4); }
    D[id] = d;
  }
  return D;
}
/** Region still inside the part after an inward offset of d mm: bitset, cell count, boundary-edge count. */
function offsetRegion(D, g, d) {
  const { nx, ny } = g, thr = 3 * d / g.cs, bits = new Uint32Array(g.words);
  let count = 0, edges = 0;
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const id = y * nx + x;
    if (D[id] > thr) {
      bits[id >>> 5] |= 1 << (id & 31); count++;
      if (x === 0 || !(D[id - 1] > thr)) edges++;
      if (x === nx - 1 || !(D[id + 1] > thr)) edges++;
      if (y === 0 || !(D[id - nx] > thr)) edges++;
      if (y === ny - 1 || !(D[id + nx] > thr)) edges++;
    }
  }
  return { bits, count, edges };
}

function popcount(a) {
  let c = 0;
  for (let i = 0; i < a.length; i++) { let v = a[i] - ((a[i] >>> 1) & 0x55555555); v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); c += (((v + (v >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; }
  return c;
}

// ---------------------------------------------------------------------------
// Calibrated against Bambu Studio 02.09 (P1S, 0.4 nozzle, Bambu PLA Basic, tree(auto) support)
const BAMBU = {"outer": 1.066, "inner": 1.031, "sparse": 1.055, "solid": 1.004, "top": 0.988, "bridge": 1.0, "first": 0.982, "overhead": 1.087, "slowdown": 1.013, "layer": 0.389};
const SUPPORT = { perVolByLayer: 0.00420682, perVol: 5.88153e-05, perAreaByLayer: 0.156036, gPerVol: 3.63285e-05, gPerArea: 0.00197066 };
// Bambu Studio default: support for faces flatter than 30 deg from horizontal.
function supportFeatures(tris) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) { for (let k = 0; k < 3; k++) min[k] = Math.min(min[k], tris[i + k]); for (let k = 0; k < 2; k++) max[k] = Math.max(max[k], tris[i + k]); }
  let vol = 0;
  for (let o = 0; o < tris.length; o += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = tris.slice(o, o + 9);
    vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  const flip = vol < 0 ? -1 : 1;
  const cs = Math.max(0.5, Math.max(max[0] - min[0], max[1] - min[1]) / 300);
  const nx = Math.ceil((max[0] - min[0]) / cs) + 1, hits = new Map();
  for (let o = 0; o < tris.length; o += 9) {
    const ax = tris[o] - min[0], ay = tris[o + 1] - min[1], az = tris[o + 2] - min[2];
    const bx = tris[o + 3] - min[0], by = tris[o + 4] - min[1], bz = tris[o + 5] - min[2];
    const cx = tris[o + 6] - min[0], cy = tris[o + 7] - min[1], cz = tris[o + 8] - min[2];
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const mx = uy * vz - uz * vy, my = uz * vx - ux * vz, mz = ux * vy - uy * vx;
    const len = Math.hypot(mx, my, mz), d = ux * vy - uy * vx;
    if (!len || Math.abs(d) < 1e-9) continue;
    const nz = flip * mz / len, over = nz < -0.866, floor = nz > 0.05;
    if (!over && !floor) continue;
    const c0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) / cs)), c1 = Math.floor(Math.max(ax, bx, cx) / cs);
    const r0 = Math.max(0, Math.floor(Math.min(ay, by, cy) / cs)), r1 = Math.floor(Math.max(ay, by, cy) / cs);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const px = (c + 0.5) * cs - ax, py = (r + 0.5) * cs - ay;
      const s = (px * vy - py * vx) / d, t = (ux * py - uy * px) / d;
      if (s < 0 || t < 0 || s + t > 1) continue;
      const id = r * nx + c; let l = hits.get(id); if (!l) hits.set(id, l = []);
      l.push([az + s * uz + t * vz, over]);
    }
  }
  let volume = 0, area = 0, height = 0;
  for (const l of hits.values()) {
    l.sort((a, b) => a[0] - b[0]);
    let base = 0;
    for (const [z, over] of l) {
      if (over && z - base > 0.4) { volume += (z - base) * cs * cs; area += cs * cs; height = Math.max(height, z); }
      base = z;
    }
  }
  return { volume, area, height };
}

// ---------------------------------------------------------------------------
// 6. Main estimate
// ---------------------------------------------------------------------------
/**
 * @param tris  Float32Array/Float64Array, 9 floats per triangle (from parseSTL / parseOBJ / 3MF)
 * @param opts  { printer:'X1C/P1S', quality:'0.20', material:'PLA', infill:0.15, walls, copies:1, calibration }
 */
export function estimatePrint(tris, opts = {}) {
  const pr = PRINTERS[opts.printer || 'X1C/P1S'], q = QUALITIES[opts.quality || '0.20'], mat = MATERIALS[opts.material || 'PLA'];
  const cal = { ...DEFAULT_CALIBRATION, ...(opts.calibration || {}) };
  const infill = opts.infill ?? 0.15, walls = opts.walls ?? q.walls, copies = Math.max(1, opts.copies || 1);
  const W = COMMON.width, J = pr.jerk;
  const mesh = prepareMesh(tris);
  if (mesh.size[2] > pr.maxHeight || mesh.size[0] > pr.bed[0] || mesh.size[1] > pr.bed[1]) throw new Error('Model larger than build volume');

  // layer z-centres
  const zs = [q.firstLayerHeight / 2], hs = [q.firstLayerHeight];
  for (let z = q.firstLayerHeight; z + q.layerHeight / 2 < mesh.size[2]; z += q.layerHeight) { zs.push(z + q.layerHeight / 2); hs.push(q.layerHeight); }
  const N = zs.length;
  const nTop = Math.max(q.topLayers, Math.ceil(q.topThickness / q.layerHeight - 1e-9)), nBot = q.bottomLayers;

  // pass 1: slice, metrics, bitmaps
  const g = makeGrid(mesh.size), layers = [], bitmaps = [];
  for (const loops of sliceLayers(mesh.tris, zs)) {
    const ms = loops.map(loopMetrics);
    layers.push({ loops, ms });
    bitmaps.push(rasterize(loops, g));
  }

  const flowArea = (w, h) => h * (w - h * (1 - Math.PI / 4));        // rounded-rectangle cross-section
  const spacing = (w, h) => w - h * (1 - Math.PI / 4);                // centre distance of adjacent lines
  const vCap = (v, w, h) => Math.min(v, pr.maxSpeed, mat.mvs / flowArea(w, h));
  const acc = a => Math.min(a, pr.maxAccel);
  const roles = { outer: 0, inner: 0, sparse: 0, solid: 0, top: 0, bridge: 0, first: 0, overhead: 0, slowdown: 0 };
  let volume = 0, total = 0;
  const layerTimes = new Float64Array(N);
  const empty = new Uint32Array(g.words);
  const minSparse = opts.minSparseArea ?? COMMON.minSparseArea;
  let prevSparse = empty;
  const counts = { layers: 0, travels: 0, holeX: 0 };
  const warnings = { openContourLayers: 0, thinWallLayers: 0 };

  // time of one job at speed factor k (k <= 1 slows the cruise speed down, floored at mat.minSpeed)
  const jobTime = (j, k = 1) => {
    const v = Math.min(j.v, Math.max(j.v * k, mat.minSpeed));
    if (j.kind === 'loop') return loopTime(j.pts, v, j.a, J) * j.f;
    return j.n * (trapezoidTime(j.seg, v, j.a, J, J) + trapezoidTime(j.conn, v, j.a, J, J));
  };

  for (let i = 0; i < N; i++) {
    const { loops, ms } = layers[i], h = hs[i], first = i === 0;
    if (!loops.length) continue;
    const jobs = [];
    let travels = 0, holeX = 0;
    const wO = first ? W.first : W.outer, wI = first ? W.first : W.inner;
    if (loops.some(l => l.open)) warnings.openContourLayers++;

    // --- region depths from the distance map (handles thin features that cannot fit all walls)
    const D = distanceMap(bitmaps[i], g);
    const base = offsetRegion(D, g, Math.min(wO / 2, g.cs));
    const dWalls = [wO / 2];
    for (let k = 1; k < walls; k++) dWalls.push(wO + (k - 0.5) * wI);
    const dInfill = wO + (walls - 1) * wI - 0.15 * wI;
    const Pan = ms.reduce((s, m) => s + offP(m, wO / 2), 0);              // analytic outer-wall length
    const Aan = ms.reduce((s, m) => s + m.A, 0);                        // analytic net area

    // --- walls: real polyline timing; inner walls scaled by the bitmap perimeter ratio
    const vO = first ? q.speed.firstWall : vCap(q.speed.outer, W.outer, h), aO = acc(first ? COMMON.accel.first : COMMON.accel.outer);
    const vI = first ? q.speed.firstWall : vCap(q.speed.inner, W.inner, h), aI = acc(first ? COMMON.accel.first : pr.defaultAccel);
    loops.forEach((pts, li) => {
      const m = ms[li];
      if (m.A > 0 && offA(m, wO / 2) <= 0) return;
      const f = Math.max(0, offP(m, wO / 2)) / m.P;
      jobs.push({ kind: 'loop', role: first ? 'first' : 'outer', pts, v: vO, a: aO, f, len: m.P * f, w: wO });
      travels += walls;
    });
    for (let k = 1; k < walls; k++) {
      const r = offsetRegion(D, g, dWalls[k]);
      const ratio = base.edges ? Math.min(1.2, r.edges / base.edges) : 0;
      if (k === 1 && ratio < 0.5) warnings.thinWallLayers++;
      if (ratio <= 0) continue;
      loops.forEach((pts, li) => {
        const m = ms[li];
        const f = Math.max(0, offP(m, wO / 2)) / m.P * ratio;
        if (f > 0) jobs.push({ kind: 'loop', role: first ? 'first' : 'inner', pts, v: vI, a: aI, f, len: m.P * f, w: wI });
      });
    }

    // --- infill region and its classification (sparse / internal solid / top / bridge)
    // infill region after a morphological opening: strips narrower than one infill line are dropped
    const R = offsetRegion(D, g, dInfill), rOpen = 0.5 * W.sparse;
    const R2 = offsetRegion(D, g, dInfill + rOpen);
    const openCount = Math.min(R.count, R2.count + R2.edges * (Math.PI / 4) * (rOpen / g.cs));
    const infArea = base.count ? Math.max(0, Aan) * openCount / base.count : 0;
    if (infArea > 0.01) {
      const infPerim = Pan * (base.edges ? (R2.edges ? R2.edges : R.edges) / base.edges : 0);
      // share of infill segment ends that meet a hole boundary -> need a travel (retract + lift) instead of an anchor
      const Pholes = ms.filter(m => m.A < 0).reduce((t, m) => t + m.P, 0), fHole = Pholes / Math.max(Pan, 1e-6);
      const chord = Math.max(1, Math.PI * infArea / Math.max(infPerim, 1e-6));
      const E = R.bits, cE = R.count || 1;
      const coverTop = new Uint32Array(g.words).fill(0xFFFFFFFF), coverBot = new Uint32Array(g.words).fill(0xFFFFFFFF);
      for (let k = 1; k <= nTop; k++) { const B = i + k < N ? bitmaps[i + k] : empty; for (let w = 0; w < g.words; w++) coverTop[w] &= B[w]; }
      for (let k = 1; k <= nBot; k++) { const B = i - k >= 0 ? bitmaps[i - k] : empty; for (let w = 0; w < g.words; w++) coverBot[w] &= B[w]; }
      const above = i + 1 < N ? bitmaps[i + 1] : empty, below = i > 0 ? bitmaps[i - 1] : empty;
      let cSolid = 0, cTop = 0, cBridge = 0;
      const tmp = new Uint32Array(1), sparseMask = new Uint32Array(g.words);
      for (let w = 0; w < g.words; w++) {
        const solidW = E[w] & ~(coverTop[w] & coverBot[w]);
        sparseMask[w] = E[w] & ~solidW;
        tmp[0] = solidW; cSolid += popcount(tmp);
        tmp[0] = E[w] & ~above[w]; cTop += popcount(tmp);
        tmp[0] = solidW & above[w] & (~below[w] | prevSparse[w]); cBridge += popcount(tmp);  // over air or over sparse infill
      }
      prevSparse = sparseMask;
      // islands too small for sparse infill are printed solid
      const isl = ms.filter(m => m.A > 0).map(m => Math.max(0, offA(m, dInfill)));
      const islSum = isl.reduce((a, b) => a + b, 0) || 1, fSmall = isl.filter(a => a < minSparse).reduce((a, b) => a + b, 0) / islSum;
      const fSolid0 = first ? 1 : cSolid / cE;
      const fSolid = Math.min(1, fSolid0 + (1 - fSolid0) * fSmall), fTop = first ? 0 : Math.min(cTop / cE, fSolid);
      const fBridge = first ? 0 : Math.min(cBridge / cE, fSolid - fTop);
      const fill = (role, area, w, v, a, density = 1) => {
        if (area <= 1e-6 || density <= 0) return;
        const s = spacing(w, h), L = area * density / s, n = Math.max(1, L / chord);
        const conn = Math.min(density < 1 ? 2 * w : s, chord);   // short anchors between sparse lines
        jobs.push({ kind: 'fill', role, n, seg: L / n, conn, v, a, len: L + n * conn, w });
        travels += 1; holeX += n * fHole;
      };
      if (first) fill('first', infArea, W.first, q.speed.firstInfill, acc(COMMON.accel.first));
      else {
        const sparseArea = infArea * (1 - fSolid);
        fill('top', infArea * fTop, W.top, vCap(q.speed.top, W.top, h), acc(COMMON.accel.top));
        fill('bridge', infArea * fBridge, W.bridge, q.speed.bridge, acc(pr.defaultAccel));
        fill('solid', infArea * (fSolid - fTop - fBridge), W.solid, vCap(q.speed.solid, W.solid, h), acc(pr.defaultAccel));
        if (infill >= 0.999) fill('solid', sparseArea, W.solid, vCap(q.speed.solid, W.solid, h), acc(pr.defaultAccel));
        else fill('sparse', sparseArea, W.sparse, vCap(q.speed.sparse, W.sparse, h), acc(pr.defaultAccel), infill);
      }
    }

    // --- layer time for `copies` parts on the plate; cooling slowdown as slicers do it:
    //     the target is checked on naive time (length / speed), then real time is re-planned at the slower speed
    const tOver = cal.layerOverhead + cal.travelOverhead * (travels + cal.holeFactor * holeX) * copies;
    counts.layers++; counts.travels += travels; counts.holeX += holeX;
    const naive = jobs.reduce((s, j) => s + j.len / j.v, 0) * copies;
    let k = 1;
    if (naive + tOver < mat.slowLayer && naive > 0) k = naive / Math.max(mat.slowLayer - tOver, 1e-3);
    let tExtr = 0, tFull = 0;
    for (const j of jobs) {
      const t = jobTime(j, k) * copies, t1 = k < 1 ? jobTime(j, 1) * copies : t;
      roles[j.role] += t1; roles.slowdown += t - t1; tExtr += t; tFull += t1;
      volume += j.len * flowArea(j.w, h) * copies;
    }
    roles.overhead += tOver;
    if (opts.debug) opts.debug.push(Object.fromEntries(Object.entries(jobs.reduce((o, j) => (o[j.role] = (o[j.role] || 0) + j.len, o), {})).map(([k, v]) => [k, +v.toFixed(1)])));
    layerTimes[i] = tExtr + tOver;
    total += tExtr + tOver;
  }

  const model = Object.entries(BAMBU).reduce((s, [k, c]) => s + c * (k === 'layer' ? counts.layers : roles[k]), 0);
  const sf = supportFeatures(mesh.tris), h = q.layerHeight;
  const supSec = (sf.volume * (SUPPORT.perVolByLayer * 0.2 / h + SUPPORT.perVol) + sf.area * SUPPORT.perAreaByLayer / h) * copies;
  const supG = (sf.volume * SUPPORT.gPerVol + sf.area * SUPPORT.gPerArea) * copies * mat.density / 1.24;
  const gramsPlain = volume / 1000 * mat.density, gramsSupport = gramsPlain + supG;
  const secondsPlain = cal.alpha * model + cal.beta, secondsSupport = cal.alpha * (model + supSec) + cal.beta;
  const seconds = opts.support ? secondsSupport : secondsPlain;
  const grams = opts.support ? gramsSupport : gramsPlain;
  return {
    seconds, secondsPlain, secondsSupport, gramsPlain, gramsSupport, modelSeconds: total, grams, filamentMeters: volume / (Math.PI * 0.875 ** 2) / 1000,
    counts, warnings, confidence: (warnings.openContourLayers / N > 0.2 || warnings.thinWallLayers / N > 0.6) ? 'low' : 'normal',
    layers: N, meshVolumeCm3: mesh.volume / 1000, size: mesh.size, breakdown: roles, layerTimes,
  };
}

/** Plate planning for a quantity: copies per plate and total time. */
export function planQuantity(tris, qty, opts = {}) {
  const pr = PRINTERS[opts.printer || 'X1C/P1S'], gap = opts.gap ?? 5;
  const { size } = prepareMesh(tris);
  const perRow = Math.max(1, Math.floor((pr.bed[0] - 10 + gap) / (size[0] + gap)));
  const perCol = Math.max(1, Math.floor((pr.bed[1] - 10 + gap) / (size[1] + gap)));
  const perPlate = Math.min(qty, perRow * perCol);
  const fullPlates = Math.floor(qty / perPlate), rest = qty % perPlate;
  const full = estimatePrint(tris, { ...opts, copies: perPlate });
  const last = rest ? estimatePrint(tris, { ...opts, copies: rest }) : null;
  const sum = k => fullPlates * full[k] + (last ? last[k] : 0);
  return { perPlate, plates: fullPlates + (rest ? 1 : 0), seconds: sum('seconds'), secondsPlain: sum('secondsPlain'), secondsSupport: sum('secondsSupport'),
           gramsEach: full.grams / perPlate, gramsPlain: full.gramsPlain / perPlate, gramsSupport: full.gramsSupport / perPlate };
}

/** Fit alpha, beta by least squares from pairs [{model: modelSeconds, actual: slicerSeconds}]. */
export function fitCalibration(pairs) {
  const n = pairs.length, sx = pairs.reduce((s, p) => s + p.model, 0), sy = pairs.reduce((s, p) => s + p.actual, 0);
  const sxx = pairs.reduce((s, p) => s + p.model * p.model, 0), sxy = pairs.reduce((s, p) => s + p.model * p.actual, 0);
  const alpha = (n * sxy - sx * sy) / (n * sxx - sx * sx), beta = (sy - alpha * sx) / n;
  return { alpha, beta };
}
