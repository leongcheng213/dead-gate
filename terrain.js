/* DEAD GATE — Shifting Grounds terrain (prototype v3).
   The arena floor is a fine grid of voxel "pixels" (4×4 per old 2-unit tile,
   0.5 units each) that re-forms between waves and in local aftershocks.
     height 0..2  walkable (step up at most 1 level, drop down any amount)
     height 3     wall: nobody stands on it, blocks bullets below its top
     lava         walkable but burns (hunters and zombies)
     clefts       glowing cracks the horde climbs out of (no fixed gates)
   Traps: a column rising into a wall under you crushes + throws you;
   lava can form where you stand. Every change is telegraphed first, and
   the traps hit zombies just as hard as hunters.
   Exposes window.DGTerrain(opts). main.js wires it in. */
(function () {
'use strict';
if (!window.THREE) return;
const THREE = window.THREE;

// Tall voxel column: one box whose side texture repeats once per unit of
// height, so a 9-high wall reads as 9 stacked voxels in a single draw.
let voxTexShared = null;
function makeVoxelTexture(repeat) {
  const S = 16;
  const cv = document.createElement('canvas'); cv.width = cv.height = S;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#cfcfcf'; cx.fillRect(0, 0, S, S);
  for (let k = 0; k < 14; k++) {
    const v = 180 + Math.floor(Math.random() * 50);
    cx.fillStyle = `rgb(${v},${v},${v})`;
    cx.fillRect(1 + Math.floor(Math.random() * (S - 2)), 1 + Math.floor(Math.random() * (S - 2)), 1, 1);
  }
  cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, S, 1); cx.fillRect(0, 0, 1, S);
  cx.fillStyle = '#777777'; cx.fillRect(0, S - 1, S, 1); cx.fillRect(S - 1, 0, 1, S);
  const tex = new THREE.CanvasTexture(cv);
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function tallVoxelGeo(w, h) {
  const geo = new THREE.BoxGeometry(w, h, w);
  const uv = geo.attributes.uv;
  // faces: +x -x +y -y +z -z, 4 verts each; stretch V on the four sides
  for (const f of [0, 1, 4, 5]) for (let k = 0; k < 4; k++) uv.setY(f * 4 + k, uv.getY(f * 4 + k) * h);
  uv.needsUpdate = true;
  return geo;
}
window.DGVoxel = {
  texture() { return voxTexShared || (voxTexShared = makeVoxelTexture(true)); },
  tallGeo: tallVoxelGeo,
  RIM_TOP: 9,
};

window.DGTerrain = function (opts) {
  const HALF = opts.half;                  // arena half size (world units)
  const SUB = 4;                           // pixels per old 2-unit tile, per side
  const CELL = 2 / SUB;                    // column footprint (0.5)
  const STEP = 1;                          // one level = 1 world unit
  const N = Math.round(HALF * 2 / CELL);   // cells per side (112)
  const NC = N * N;
  const WALL = 3;
  // Walls stand 9 units tall (3x a normal 3-level stack) so nobody mistakes
  // them for something climbable. Levels 0..2 are 1 unit each; the last
  // level (2 -> 3) stretches up to the wall top.
  const WALL_TOP = 4.5;   // interior walls (the arena rim stays 9)
  function topOf(c) { return (c <= 2 ? c : c <= 3 ? 2 + (c - 2) * (WALL_TOP - 2) : WALL_TOP + (c - 3)) * STEP; }
  const LAYERS = 4;                        // max voxels drawn per column
  const EXT_H = 9;                         // wall extension box under the top voxels
  const MAX_CLEFTS = 6;
  const INF = 1e9;

  const cur = new Float32Array(NC);        // physical height (levels; float while moving)
  const from = new Float32Array(NC);
  const tgt = new Uint8Array(NC);          // height after the current shift (whole levels)
  const fine = new Float32Array(NC);       // ...and the real shape: some ledges are cut into half-step stairs
  const lava = new Uint8Array(NC);         // live lava
  const lavaNext = new Uint8Array(NC);     // lava after the current shift
  const locked = new Uint8Array(NC);       // cells a shift may not touch (open clefts)
  let reachNext = new Uint8Array(NC);      // cells the hunters can get to after the shift
  let escNext = new Uint8Array(NC);        // ...and can get back out of
  const trapZone = new Uint8Array(NC);     // sealed sinkhole floors (no way out by design)
  const jit = new Float32Array(NC);
  const dist = new Float32Array(NC);       // flow field distance to nearest hunter
  for (let i = 0; i < NC; i++) jit[i] = (Math.random() - 0.5) * 0.16;

  const T = {
    CELL, STEP, N, WALL, SUB, WALL_TOP, topOf,
    active: false,
    state: 'idle',        // idle | warn | rise
    kind: 'full',         // full (between waves) | local (aftershock)
    shiftId: 0,
    t: 0, warnDur: 2.0, riseDur: 1.4,
    layoutName: '', lastLayout: '',
    mesh: null, group: null,
    clefts: [],
    onRise: null, onDone: null,
  };
  let pendingClefts = null;

  // ---------- grid helpers ----------
  function gOf(v) { return Math.max(0, Math.min(N - 1, Math.floor((v + HALF) / CELL))); }
  function cOf(g) { return -HALF + (g + 0.5) * CELL; }
  function idx(gx, gz) { return gz * N + gx; }
  function cellOf(x, z) { return idx(gOf(x), gOf(z)); }
  function lvl(i) { return Math.round(cur[i]); }
  function walkable(i) { return cur[i] <= 2.5; }
  function nb4(a, out) {
    const ax = a % N, az = (a / N) | 0;
    out[0] = ax > 0 ? a - 1 : -1; out[1] = ax < N - 1 ? a + 1 : -1;
    out[2] = az > 0 ? a - N : -1; out[3] = az < N - 1 ? a + N : -1;
    return out;
  }
  const NBA = new Int32Array(4), NBB = new Int32Array(4), NBC = new Int32Array(4);
  T.cellOf = cellOf;
  T.cellCenter = (i) => ({ x: cOf(i % N), z: cOf((i / N) | 0) });
  T.levelAt = (x, z) => lvl(cellOf(x, z));
  T.isLava = (x, z) => lava[cellOf(x, z)] === 1;
  T.heights = cur;
  T.targets = tgt;
  T.lava = lava;
  T.reach = () => reachNext;
  T.escape = () => escNext;
  T.trapZone = trapZone;
  // Standing somewhere you can't climb out of (a sealed sinkhole, or the foot
  // of a cliff with no way round)? Only meaningful while the ground is still.
  T.trapped = function (x, z) {
    if (!T.active || T.state !== 'idle') return false;
    const gx = gOf(x), gz = gOf(z);
    let anyReach = false;
    for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
      const X = gx + dx, Z = gz + dz;
      if (X < 0 || Z < 0 || X >= N || Z >= N) continue;
      const j = idx(X, Z);
      if (escNext[j]) return false;
      if (reachNext[j]) anyReach = true;
    }
    return anyReach;
  };

  // A column you stood on (or above) when the shift began lifts you with it.
  function ridable(i, y) { return T.state === 'rise' && topOf(from[i]) <= y + 0.3; }
  // climb undefined: the horde's rule (step up 1, walls always solid).
  // climb given (hunters): anything more than `climb` above your feet is a wall
  // -- with climb ~0 you only get up a step by jumping onto it.
  function solidFor(i, y, climb) {
    if (climb === undefined) return cur[i] > 2.5 || (cur[i] * STEP - y) > 1.5;
    if (ridable(i, y)) return false;
    return topOf(cur[i]) - y > climb;
  }
  T.solidFor = solidFor;
  // Standing on top of a wall (it rose under you, or you walked across from one)
  T.onWall = function (x, z, y) {
    if (!T.active) return false;
    const i = cellOf(x, z);
    return cur[i] > 2.5 && y >= topOf(cur[i]) - 0.6;
  };

  // Feet height: the highest walkable pixel under a small foot pad, so a body
  // doesn't sink into a one-pixel notch at the edge of a ledge.
  T.heightAt = function (x, z, y, tol) {
    if (y !== undefined) return feetAt(x, z, y, tol);
    const i = cellOf(x, z), base = cur[i];
    if (base > 2.5) return topOf(base);
    let h = base;
    const r = 0.3;
    const gx0 = gOf(x - r), gx1 = gOf(x + r), gz0 = gOf(z - r), gz1 = gOf(z + r);
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const c = cur[idx(gx, gz)];
      if (c <= 2.5 && c > h && c - base <= 1.5) h = c;
    }
    return h * STEP;
  };

  // Hunters: the highest top under the foot pad that is not above your feet
  // (no automatic step-up), plus anything that is carrying you up.
  function feetAt(x, z, y, tol) {
    if (tol === undefined) tol = 0.08;
    const r = 0.3;
    const gx0 = gOf(x - r), gx1 = gOf(x + r), gz0 = gOf(z - r), gz1 = gOf(z + r);
    let best = -1, low = -1;
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const j = idx(gx, gz), t = topOf(cur[j]);
      if (t > best && (t <= y + tol || ridable(j, y))) best = t;
      if (cur[j] <= 2.5 && t > low) low = t;
    }
    if (best >= 0) return best;
    // knocked into a column (no floor at or below the feet): stand on the
    // walkable ground there -- never get popped up onto a wall top
    return low >= 0 ? low : topOf(cur[cellOf(x, z)]);
  }

  // A column under (x,z) is rising into a wall right now.
  // Checked under the whole foot pad: half your feet on a red pixel is enough.
  T.crushing = function (x, z) {
    if (T.state !== 'rise') return false;
    const r = 0.35;
    const gx0 = gOf(x - r), gx1 = gOf(x + r), gz0 = gOf(z - r), gz1 = gOf(z + r);
    for (let gz = gz0; gz <= gz1; gz++) for (let gx = gx0; gx <= gx1; gx++) {
      const i = idx(gx, gz);
      if (tgt[i] === WALL && from[i] < 2.5 && cur[i] > Math.min(from[i] + 0.6, 2.4)) return true;
    }
    return false;
  };
  // The ground under (x,z) is heaving (rising or sinking) right now.
  T.heaving = function (x, z) {
    if (T.state !== 'rise') return false;
    const i = cellOf(x, z);
    return tgt[i] !== Math.round(from[i]);
  };

  // nearest connected, non-lava pixel with room for a body of radius r
  function fits(j, r) {
    const k = r > 0.8 ? 2 : 1;
    const jx = j % N, jz = (j / N) | 0, h = tgt[j];
    for (let dz = -k; dz <= k; dz++) for (let dx = -k; dx <= k; dx++) {
      const x = jx + dx, z = jz + dz;
      if (x < 0 || z < 0 || x >= N || z >= N) return false;
      const t = tgt[idx(x, z)];
      if (t >= WALL || t > h + 1) return false;
    }
    return true;
  }
  function nearestOpen(i, r) {
    const ix = i % N, iz = (i / N) | 0;
    for (let d = 1; d < 40; d++) {
      let best = -1, bd = INF;
      for (let dz = -d; dz <= d; dz++) for (let dx = -d; dx <= d; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== d) continue;
        const x = ix + dx, z = iz + dz;
        if (x < 0 || z < 0 || x >= N || z >= N) continue;
        const j = idx(x, z);
        if (!escNext[j] || lavaNext[j] || !fits(j, r)) continue;
        const dd = dx * dx + dz * dz;
        if (dd < bd) { bd = dd; best = j; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  // Hunters only: the nearest spot you could stand at from height y (a
  // short hop, never across the map). -1 if there's none close by.
  function nearestStand(i, y, r) {
    const ix = i % N, iz = (i / N) | 0;
    for (let d = 1; d <= 8; d++) {
      let best = -1, bd = INF;
      for (let dz = -d; dz <= d; dz++) for (let dx = -d; dx <= d; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== d) continue;
        const x = ix + dx, z = iz + dz;
        if (x < 1 || z < 1 || x >= N - 1 || z >= N - 1) continue;
        const j = idx(x, z);
        if (cur[j] > 2.5 || topOf(cur[j]) - y > 0.6) continue;
        let room = true;     // enough floor for the body (no wall right there)
        for (let k = 0; k < 4 && room; k++) { const n = [j - 1, j + 1, j - N, j + N][k]; if (cur[n] > 2.5) room = false; }
        if (!room) continue;
        const dd = dx * dx + dz * dz + (lava[j] ? 50 : 0);
        if (dd < bd) { bd = dd; best = j; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }
  T.resolve = function (p, r, climb) {
    if (!T.active) return;
    // inside a column (just crushed, or knocked into it): thrown to open ground
    const ci = cellOf(p.x, p.z);
    const inside = climb === undefined
      ? (cur[ci] > 2.5 || (T.state !== 'rise' && cur[ci] * STEP - p.y > 1.5))
      : (T.state !== 'rise' && topOf(cur[ci]) - p.y > 1.5);
    if (inside) {
      let o = climb !== undefined ? nearestStand(ci, p.y, r) : -1;
      if (o < 0) o = nearestOpen(ci, r);
      if (o >= 0) { p.x = cOf(o % N); p.z = cOf((o / N) | 0); }
    }
    const y = p.y;
    const g0x = gOf(p.x - r), g1x = gOf(p.x + r);
    const g0z = gOf(p.z - r), g1z = gOf(p.z + r);
    for (let gz = g0z; gz <= g1z; gz++) {
      for (let gx = g0x; gx <= g1x; gx++) {
        const i = idx(gx, gz);
        if (!solidFor(i, y, climb)) continue;
        const x0 = -HALF + gx * CELL, z0 = -HALF + gz * CELL;
        const x1 = x0 + CELL, z1 = z0 + CELL;
        const cx = Math.max(x0, Math.min(x1, p.x));
        const cz = Math.max(z0, Math.min(z1, p.z));
        const dx = p.x - cx, dz = p.z - cz;
        const d2 = dx * dx + dz * dz;
        if (d2 >= r * r) continue;
        if (d2 > 1e-8) {
          const d = Math.sqrt(d2);
          p.x = cx + (dx / d) * r;
          p.z = cz + (dz / d) * r;
        } else {
          const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
          const px = CELL / 2 + r - Math.abs(p.x - mx);
          const pz = CELL / 2 + r - Math.abs(p.z - mz);
          if (px < pz) p.x += (p.x >= mx ? px : -px);
          else p.z += (p.z >= mz ? pz : -pz);
        }
      }
    }
  };

  T.blocksPoint = function (x, y, z) {
    if (!T.active) return false;
    return y < topOf(cur[cellOf(x, z)]) - 0.02;
  };

  // ---------- look ----------
  const PAL = opts.palette || {};
  const levelCols = [
    new THREE.Color(PAL.l0 || 0x2c4752),
    new THREE.Color(PAL.l1 || 0x3f6b74),
    new THREE.Color(PAL.l2 || 0x5f9496),
    new THREE.Color(PAL.wall || 0x4a2a36),
  ];
  const lavaCol = new THREE.Color(0xff5a14);
  const lavaHot = new THREE.Color(0xffc040);
  const warnCrush = new THREE.Color(0xff1a1a);
  const warnUp = new THREE.Color(0xf4f0c8);   // pale: harmless rise (lava is the orange one)
  const warnDown = new THREE.Color(0x36c8ff);
  const warnLava = new THREE.Color(0xff6a00);
  const tmpC = new THREE.Color();
  const tmpM = new THREE.Matrix4();
  const zeroM = new THREE.Matrix4().makeScale(0, 0, 0);
  const shadeK = [], lavaK = [];
  for (let k = 0; k <= LAYERS; k++) { shadeK.push(Math.pow(0.68, k)); lavaK.push(Math.pow(0.5, k)); }

  function voxelTexture() {
    const S = 16;
    const cv = document.createElement('canvas'); cv.width = cv.height = S;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#cfcfcf'; cx.fillRect(0, 0, S, S);
    for (let k = 0; k < 14; k++) {
      const v = 180 + Math.floor(Math.random() * 50);
      cx.fillStyle = `rgb(${v},${v},${v})`;
      cx.fillRect(1 + Math.floor(Math.random() * (S - 2)), 1 + Math.floor(Math.random() * (S - 2)), 1, 1);
    }
    cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, S, 1); cx.fillRect(0, 0, 1, S);
    cx.fillStyle = '#777777'; cx.fillRect(0, S - 1, S, 1); cx.fillRect(S - 1, 0, 1, S);
    const tex = new THREE.CanvasTexture(cv);
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    return tex;
  }
  let glowTex = null;
  function radialTexture() {
    if (glowTex) return glowTex;
    const S = 64;
    const cv = document.createElement('canvas'); cv.width = cv.height = S;
    const cx = cv.getContext('2d');
    const gr = cx.createRadialGradient(S / 2, S / 2, 2, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(255,255,255,0.9)');
    gr.addColorStop(0.45, 'rgba(255,255,255,0.3)');
    gr.addColorStop(1, 'rgba(255,255,255,0)');
    cx.fillStyle = gr; cx.fillRect(0, 0, S, S);
    glowTex = new THREE.CanvasTexture(cv);
    return glowTex;
  }

  let lights = [];
  let ext = null;   // tall lower part of wall columns (one box per cell)
  T.build = function (group) {
    T.active = true;
    T.state = 'idle';
    T.group = group;
    T.clefts = [];
    pendingClefts = null;
    lava.fill(0); lavaNext.fill(0); locked.fill(0);
    const geo = new THREE.BoxGeometry(CELL, STEP, CELL);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: voxelTexture(), roughness: 0.95 });
    const mesh = new THREE.InstancedMesh(geo, mat, NC * LAYERS);
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    T.mesh = mesh;
    group.add(mesh);
    ext = new THREE.InstancedMesh(tallVoxelGeo(CELL, EXT_H),
      new THREE.MeshStandardMaterial({ color: 0xffffff, map: window.DGVoxel.texture(), roughness: 0.95 }), NC);
    ext.castShadow = true; ext.receiveShadow = true; ext.frustumCulled = false;
    group.add(ext);
    const pit = new THREE.Mesh(new THREE.PlaneGeometry(HALF * 2 + 8, HALF * 2 + 8),
      new THREE.MeshBasicMaterial({ color: 0x050608 }));
    pit.rotation.x = -Math.PI / 2; pit.position.y = -LAYERS * STEP - 0.1;
    group.add(pit);
    // fixed light pool for clefts: toggling intensity never recompiles shaders
    lights = [];
    for (let k = 0; k < MAX_CLEFTS; k++) {
      const l = new THREE.PointLight(0xff3018, 0, 11);
      l.position.set(0, -20, 0);
      group.add(l);
      lights.push(l);
    }
    writeMatrices();
    writeColors(0);
  };

  function baseColor(i, k, out) {
    const L = Math.min(WALL, Math.max(0, Math.round(T.state === 'rise' ? tgt[i] : cur[i])));
    const isLava = T.state === 'rise' ? lavaNext[i] : lava[i];
    out.copy(isLava && L < WALL ? lavaCol : levelCols[L]);
    // walls shade gently so the whole 9-unit face stays red
    let m = (isLava ? lavaK[k] : L === WALL ? 1 - 0.07 * k : shadeK[k]) * (1 + jit[i]);
    // cliff lip: a pale edge on any pixel with a 2-level drop beside it,
    // so you can see where stepping off is a one-way trip
    if (k === 0 && L === 2 && !isLava) {
      const src = T.state === 'rise' ? tgt : cur;
      const gx = i % N, gz = (i / N) | 0;
      if ((gx > 0 && src[i - 1] < 0.5) || (gx < N - 1 && src[i + 1] < 0.5) ||
          (gz > 0 && src[i - N] < 0.5) || (gz < N - 1 && src[i + N] < 0.5)) m *= 1.45;
    }
    out.multiplyScalar(m);
    return out;
  }
  // Only the voxels you can actually see are drawn: a column shows as many
  // layers as it stands above its lowest neighbour (the arena rim shows all).
  // (in world units: a wall shows its full 9-unit face)
  function depthFor(i) {
    const gx = i % N, gz = (i / N) | 0, t = topOf(cur[i]);
    if (gx === 0 || gz === 0 || gx === N - 1 || gz === N - 1) return t + LAYERS * STEP;
    const m = Math.min(topOf(cur[i - 1]), topOf(cur[i + 1]), topOf(cur[i - N]), topOf(cur[i + N]));
    return t - m;
  }
  function writeMatrices() {
    if (!T.mesh) return;
    for (let i = 0; i < NC; i++) {
      const x = cOf(i % N), z = cOf((i / N) | 0);
      const top = topOf(cur[i]);
      const d = depthFor(i);
      const n = Math.max(1, Math.min(LAYERS, Math.ceil(d / STEP - 0.001)));
      for (let k = 0; k < LAYERS; k++) {
        if (k < n) { tmpM.makeTranslation(x, top - (k + 0.5) * STEP, z); T.mesh.setMatrixAt(i * LAYERS + k, tmpM); }
        else T.mesh.setMatrixAt(i * LAYERS + k, zeroM);
      }
      if (d > LAYERS * STEP + 0.01) { tmpM.makeTranslation(x, top - LAYERS * STEP - EXT_H / 2, z); ext.setMatrixAt(i, tmpM); }
      else ext.setMatrixAt(i, zeroM);
    }
    T.mesh.instanceMatrix.needsUpdate = true;
    ext.instanceMatrix.needsUpdate = true;
  }
  function warnOf(i) {
    const now = Math.round(cur[i]);
    if (tgt[i] === WALL && now < WALL) return 1;          // crush zone
    if (lavaNext[i] && !lava[i]) return 2;                // lava forming
    if (tgt[i] > now) return 3;
    if (tgt[i] < now) return 4;
    return 0;
  }
  const WARN_COL = [null, warnCrush, warnLava, warnUp, warnDown];
  const WARN_AMP = [[0, 0], [0.45, 0.55], [0.35, 0.5], [0.25, 0.35], [0.25, 0.35]];
  let warnList = new Int32Array(0);
  function colorCell(i, w, pulse) {
    const wc = WARN_COL[w], a = WARN_AMP[w];
    const amt = a[0] + a[1] * pulse;
    for (let k = 0; k < LAYERS; k++) {
      baseColor(i, k, tmpC);
      if (wc && k <= 1) tmpC.lerp(wc, amt * (k === 0 ? 1 : 0.5));
      T.mesh.setColorAt(i * LAYERS + k, tmpC);
    }
  }
  function writeColors(pulse) {
    if (!T.mesh) return;
    const warn = T.state === 'warn';
    for (let i = 0; i < NC; i++) {
      colorCell(i, warn ? warnOf(i) : 0, pulse);
      ext.setColorAt(i, baseColor(i, LAYERS, tmpC));
    }
    T.mesh.instanceColor.needsUpdate = true;
    ext.instanceColor.needsUpdate = true;
  }
  // while warning only the cells that are going to change get repainted
  function pulseWarn(pulse) {
    if (!T.mesh) return;
    for (let k = 0; k < warnList.length; k++) { const i = warnList[k]; colorCell(i, warnOf(i), pulse); }
    T.mesh.instanceColor.needsUpdate = true;
  }
  let lavaList = [];
  function rebuildLavaList() { lavaList = []; for (let i = 0; i < NC; i++) if (lava[i]) lavaList.push(i); }
  // lava shimmer on the top voxel of every lava cell
  function animateLava(time) {
    if (!T.mesh || T.state !== 'idle' || !lavaList.length) return;
    for (const i of lavaList) {
      const f = 0.5 + 0.5 * Math.sin(time * 3 + (i % 13) * 0.6 + ((i / N) | 0) * 0.35);
      tmpC.copy(lavaCol).lerp(lavaHot, f * 0.6).multiplyScalar(1 + jit[i]);
      T.mesh.setColorAt(i * LAYERS, tmpC);
    }
    T.mesh.instanceColor.needsUpdate = true;
  }

  // ---------- clefts: the horde climbs out of these ----------
  const crackMat = new THREE.MeshBasicMaterial({ color: 0xff4a22 });
  const pitMat = new THREE.MeshBasicMaterial({ color: 0x160303 });
  function makeCleftMesh() {
    const g = new THREE.Group();
    const pit = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.04, 1.5), pitMat);
    g.add(pit);
    const a0 = Math.random() * Math.PI;
    for (let k = 0; k < 4; k++) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(1.7 - k * 0.25, 0.06, 0.13), crackMat);
      s.rotation.y = a0 + (k - 1.5) * 0.55 + (Math.random() - 0.5) * 0.3;
      s.position.set((Math.random() - 0.5) * 0.4, 0.03, (Math.random() - 0.5) * 0.4);
      g.add(s);
    }
    const glow = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 4.2),
      new THREE.MeshBasicMaterial({ map: radialTexture(), color: 0xff3a1a, transparent: true, opacity: 0.55,
        blending: THREE.AdditiveBlending, depthWrite: false }));
    glow.rotation.x = -Math.PI / 2; glow.position.y = 0.05;
    g.add(glow);
    return g;
  }
  const CLEFT_R = 2;   // cleft pad: 5×5 pixels kept flat and locked
  function forPad(i, f) {
    const ix = i % N, iz = (i / N) | 0;
    for (let dz = -CLEFT_R; dz <= CLEFT_R; dz++) for (let dx = -CLEFT_R; dx <= CLEFT_R; dx++) {
      const x = ix + dx, z = iz + dz;
      if (x >= 0 && z >= 0 && x < N && z < N) f(idx(x, z));
    }
  }
  function closeClefts() {
    for (const c of T.clefts) { if (c.group && T.group) T.group.remove(c.group); }
    for (const l of lights) { l.intensity = 0; l.position.y = -20; }
    T.clefts = [];
    locked.fill(0);
  }
  function openClefts(cells) {
    closeClefts();
    cells.forEach((i, k) => {
      const x = cOf(i % N), z = cOf((i / N) | 0);
      const g = makeCleftMesh();
      g.position.set(x, cur[i] * STEP + 0.02, z);
      g.scale.set(0.01, 1, 0.01);
      T.group.add(g);
      const light = lights[k];
      light.position.set(x, cur[i] * STEP + 1.4, z);
      light.intensity = 0;
      T.clefts.push({ i, pos: { x, z }, group: g, light, glow: light, open: 0 });
      forPad(i, (j) => { locked[j] = 1; });
    });
  }
  // connected, flat 5×5 pad, no lava, far from hunters and other clefts
  function chooseClefts(h, lv, reach, avoid, count) {
    const out = [];
    for (let tries = 0; tries < 3000 && out.length < count; tries++) {
      const i = (Math.random() * NC) | 0;
      if (!reach[i] || h[i] >= WALL || lv[i]) continue;
      const ix = i % N, iz = (i / N) | 0;
      if (ix < CLEFT_R + 1 || iz < CLEFT_R + 1 || ix >= N - CLEFT_R - 1 || iz >= N - CLEFT_R - 1) continue;
      let ok = true;
      forPad(i, (j) => { if (h[j] !== h[i] || lv[j] || !reach[j]) ok = false; });
      if (!ok) continue;
      const x = cOf(ix), z = cOf(iz);
      const minHunter = tries < 2000 ? 15 : 10;
      if (avoid.some((p) => Math.hypot(p.x - x, p.z - z) < minHunter)) continue;
      if (out.some((o) => Math.hypot(cOf(o % N) - x, cOf((o / N) | 0) - z) < 11)) continue;
      out.push(i);
    }
    return out;
  }

  // ---------- layout generators (asymmetric, irregular at pixel scale) ----------
  function rnd(n) { return Math.floor(Math.random() * n); }
  // smooth value noise sampled on the cell grid, 0..1 (scale in cells)
  function noise(scale) {
    const cw = Math.ceil(N / scale) + 2;
    const g = new Float32Array(cw * cw);
    for (let k = 0; k < g.length; k++) g[k] = Math.random();
    const s = (u) => u * u * (3 - 2 * u);
    return (gx, gz) => {
      const fx = gx / scale, fz = gz / scale, ix = Math.floor(fx), iz = Math.floor(fz);
      const tx = s(fx - ix), tz = s(fz - iz);
      const a = g[iz * cw + ix], b = g[iz * cw + ix + 1], c = g[(iz + 1) * cw + ix], d = g[(iz + 1) * cw + ix + 1];
      return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
    };
  }
  function field(fn) {
    const f = new Float32Array(NC);
    for (let gz = 0; gz < N; gz++) for (let gx = 0; gx < N; gx++) f[idx(gx, gz)] = fn(gx, gz);
    return f;
  }
  // map a field to levels by rank, so every wave gets the intended mix
  function quantize(f, shares) {
    const order = Array.from({ length: NC }, (_, i) => i).sort((a, b) => f[a] - f[b]);
    const h = new Uint8Array(NC);
    let k = 0;
    shares.forEach((share, level) => {
      const n = level === shares.length - 1 ? NC - k : Math.round(share * NC);
      for (let j = 0; j < n && k < NC; j++) h[order[k++]] = level;
    });
    return h;
  }
  // chew the edges between levels so nothing has a clean outline
  function roughen(h, iters, p) {
    const src = new Uint8Array(NC);
    for (let it = 0; it < iters; it++) {
      src.set(h);
      for (let i = 0; i < NC; i++) {
        if (locked[i] || Math.random() > p) continue;
        nb4(i, NBA);
        const n = NBA[rnd(4)];
        if (n >= 0 && src[n] !== src[i]) h[i] = src[n];
      }
    }
  }
  // drop lone pixels (single spikes / pin holes) that only snag movement
  function despeckle(h) {
    const src = Uint8Array.from(h);
    const cnt = new Uint8Array(4);
    for (let i = 0; i < NC; i++) {
      if (locked[i]) continue;
      nb4(i, NBA);
      cnt.fill(0);
      let best = -1, bc = 0;
      for (let k = 0; k < 4; k++) {
        const n = NBA[k]; if (n < 0) continue;
        const v = src[n]; cnt[v]++;
        if (cnt[v] > bc) { bc = cnt[v]; best = v; }
      }
      if (bc >= 3 && best !== src[i]) h[i] = best;
    }
  }
  function lavaBlobs(h, lv, count, sizeMin, sizeMax) {
    for (let b = 0; b < count; b++) {
      let seed = -1;
      for (let t = 0; t < 200 && seed < 0; t++) { const i = (Math.random() * NC) | 0; if (h[i] === 0 && !lv[i]) seed = i; }
      if (seed < 0) continue;
      const want = sizeMin + rnd(sizeMax - sizeMin + 1);
      const blob = [seed]; lv[seed] = 1;
      for (let t = 0; t < want * 12 && blob.length < want; t++) {
        // bias growth toward recent cells: long fingers, not round puddles
        const from = blob[blob.length - 1 - rnd(Math.min(blob.length, 8))];
        nb4(from, NBA);
        const n = NBA[rnd(4)];
        if (n < 0 || h[n] !== 0 || lv[n]) continue;
        lv[n] = 1; blob.push(n);
      }
    }
  }
  function lavaCount(round) { return round < 2 ? 0 : Math.min(5, 1 + Math.floor(round / 3)); }

  const LAYOUTS = {
    // rolling hills: valleys, ridges, jagged cliffs; lava pools in the low ground
    LANDSCAPE: (round) => {
      const big = noise(26 + Math.random() * 12), mid = noise(11), small = noise(4);
      const f = field((x, z) => 0.62 * big(x, z) + 0.26 * mid(x, z) + 0.12 * small(x, z) + (Math.random() - 0.5) * 0.03);
      const h = quantize(f, [0.38, 0.29, 0.21, 0.12]);
      roughen(h, 2, 0.35); despeckle(h);
      const lv = new Uint8Array(NC);
      lavaBlobs(h, lv, lavaCount(round), 40, 95);
      return { h, lava: lv };
    },
    // high plateau split by winding gorges; lava runs along the gorge floor
    CANYON: (round) => {
      const n = noise(22), m = noise(6);
      const f = field((x, z) => 0.8 * n(x, z) + 0.2 * m(x, z));
      const h = quantize(f, [0, 0.35, 0.53, 0.12]);
      roughen(h, 2, 0.3); despeckle(h);
      const lv = new Uint8Array(NC);
      const patch = noise(7);
      const rivers = 2 + rnd(2);
      for (let r = 0; r < rivers; r++) {
        const vertical = Math.random() < 0.5;
        let a = 12 + Math.random() * (N - 24), drift = 0, w = 6 + rnd(3);
        let bankA = 2, bankB = 2;
        for (let b = 0; b < N; b++) {
          drift = Math.max(-0.7, Math.min(0.7, drift + (Math.random() - 0.5) * 0.35));
          a = Math.max(3, Math.min(N - 13, a + drift + (Math.random() - 0.5) * 0.8));
          if (Math.random() < 0.3) w = Math.max(5, Math.min(10, w + rnd(3) - 1));
          if (Math.random() < 0.3) bankA = Math.max(0, Math.min(4, bankA + rnd(3) - 1));
          if (Math.random() < 0.3) bankB = Math.max(0, Math.min(4, bankB + rnd(3) - 1));
          const a0 = Math.round(a);
          const put = (t, v) => {
            const g = a0 + t; if (g < 0 || g >= N) return -1;
            const i = vertical ? idx(g, b) : idx(b, g);
            if (v === 0) h[i] = 0; else if (h[i] > 1) h[i] = 1;
            return i;
          };
          for (let t = 0; t < w; t++) {
            const i = put(t, 0);
            const mid = Math.abs(t - (w - 1) / 2) < 1.6;
            if (i >= 0 && round >= 3 && r === 0 && mid && b > 8 && b < N - 9 &&
                patch(vertical ? a0 + t : b, vertical ? b : a0 + t) > 0.5) lv[i] = 1;
          }
          for (let t = 1; t <= bankA; t++) put(-t, 1);
          for (let t = 0; t < bankB; t++) put(w + t, 1);
        }
      }
      return { h, lava: lv };
    },
    // braided maze: wobbly corridors, crumbling walls, some low (climb from a ledge)
    MAZE: (round) => {
      const C = 9, P = 12, CW = 8, O = 4;
      const h = new Uint8Array(NC).fill(WALL);
      const corr = (c) => O + c * P;
      const seen = new Uint8Array(C * C);
      const carveCell = (cx, cz) => {
        for (let dz = 0; dz < CW; dz++) for (let dx = 0; dx < CW; dx++) h[idx(corr(cx) + dx, corr(cz) + dz)] = 0;
      };
      const carveLink = (ax, az, bx, bz) => {
        for (let d = 0; d < P - CW; d++) for (let e = 0; e < CW; e++) {
          if (ax !== bx) h[idx(corr(Math.min(ax, bx)) + CW + d, corr(az) + e)] = 0;
          else h[idx(corr(ax) + e, corr(Math.min(az, bz)) + CW + d)] = 0;
        }
      };
      const stack = [[rnd(C), rnd(C)]];
      seen[stack[0][1] * C + stack[0][0]] = 1; carveCell(stack[0][0], stack[0][1]);
      while (stack.length) {
        const [x, z] = stack[stack.length - 1];
        const opts2 = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => [x + dx, z + dz])
          .filter(([nx, nz]) => nx >= 0 && nz >= 0 && nx < C && nz < C && !seen[nz * C + nx]);
        if (!opts2.length) { stack.pop(); continue; }
        const [nx, nz] = opts2[rnd(opts2.length)];
        seen[nz * C + nx] = 1; carveCell(nx, nz); carveLink(x, z, nx, nz);
        stack.push([nx, nz]);
      }
      // braid: extra links so it's a labyrinth with loops, not a dead-end trap
      for (let k = 0; k < 14; k++) {
        const x = rnd(C), z = rnd(C), horiz = Math.random() < 0.5;
        const nx = horiz ? x + 1 : x, nz = horiz ? z : z + 1;
        if (nx >= C || nz >= C) continue;
        carveLink(x, z, nx, nz);
      }
      // outer ring walkway along the arena wall
      for (let g = 0; g < N; g++) for (let t = 0; t < O; t++) {
        h[idx(g, t)] = 0; h[idx(g, N - 1 - t)] = 0; h[idx(t, g)] = 0; h[idx(N - 1 - t, g)] = 0;
      }
      // crumble: walls lose chunks, corridors get bulges, so nothing is ruler-straight
      const crumb = noise(5), src = Uint8Array.from(h);
      for (let i = 0; i < NC; i++) {
        nb4(i, NBA);
        let edge = false;
        for (let k = 0; k < 4; k++) if (NBA[k] >= 0 && src[NBA[k]] !== src[i]) edge = true;
        if (!edge) continue;
        const v = crumb(i % N, (i / N) | 0) + (Math.random() - 0.5) * 0.25;
        if (src[i] === WALL && v > 0.52) h[i] = 0;
        else if (src[i] === 0 && v < 0.26) h[i] = WALL;
      }
      roughen(h, 1, 0.25);
      despeckle(h);
      // raised districts + low walls you can climb over from a ledge
      const dist2 = noise(30), low = noise(6);
      for (let i = 0; i < NC; i++) {
        const v = dist2(i % N, (i / N) | 0);
        if (h[i] === 0 && v > 0.62) h[i] = 1;
        else if (h[i] === WALL && v > 0.66 && low(i % N, (i / N) | 0) > 0.45) h[i] = 2;
      }
      const lv = new Uint8Array(NC);
      lavaBlobs(h, lv, lavaCount(round), 25, 60);
      return { h, lava: lv };
    },
    // broken walls and rubble on lumpy ground
    RUINS: (round) => {
      const n = noise(18), m = noise(5);
      const f = field((x, z) => 0.75 * n(x, z) + 0.25 * m(x, z));
      const h = quantize(f, [0.55, 0.32, 0.13, 0]);
      roughen(h, 2, 0.3); despeckle(h);
      const segs = 9 + Math.min(8, round >> 1);
      for (let k = 0; k < segs; k++) {
        let x = 4 + rnd(N - 8), z = 4 + rnd(N - 8);
        const len = 12 + rnd(22), turn = Math.random() < 0.4 ? 8 + rnd(12) : 999;
        const thick = Math.random() < 0.3 ? 3 : 2;
        let hz = Math.random() < 0.5, gap = 0, wob = 0;
        for (let s = 0; s < len; s++) {
          if (x < 1 || z < 1 || x >= N - 1 || z >= N - 1) break;
          if (gap > 0) gap--;
          else if (Math.random() < 0.07) gap = 3 + rnd(3);       // a breach you can walk through
          if (Math.random() < 0.12) wob = Math.max(-1, Math.min(1, wob + rnd(3) - 1));
          if (!gap) {
            for (let t = 0; t < thick; t++) {
              const px = hz ? x : x + t + wob, pz = hz ? z + t + wob : z;
              if (px < 0 || pz < 0 || px >= N || pz >= N) continue;
              if (Math.random() > 0.1) h[idx(px, pz)] = WALL;  // crumbled masonry
            }
          }
          // rubble spills next to the wall
          if (Math.random() < 0.25) {
            const side = (Math.random() < 0.5 ? -1 : thick) + (Math.random() < 0.5 ? 0 : (Math.random() < 0.5 ? -1 : 1));
            const px = hz ? x : x + side, pz = hz ? z + side : z;
            if (px >= 0 && pz >= 0 && px < N && pz < N && h[idx(px, pz)] < 2) h[idx(px, pz)]++;
          }
          if (s === turn) hz = !hz;
          if (hz) x++; else z++;
        }
      }
      const lv = new Uint8Array(NC);
      lavaBlobs(h, lv, lavaCount(round), 25, 70);
      return { h, lava: lv };
    },
  };
  T.layoutNames = Object.keys(LAYOUTS);

  // ---------- cliffs: terraces and sinkholes ----------
  // A terrace is a mesa at level 2 you can only get onto by a stair on one
  // side; every other edge is a sheer 2-level drop. Step off and you can't
  // climb back — walk round to the stair. A sinkhole is a basin ringed by a
  // high rim: climb the outer slope, drop in... and only some have a stair
  // out. The sealed ones hold you until the ground shifts again.
  function blobShape(cx, cz, r, rough) {
    const nz = noise(5), ph = Math.random() * 6.283, k = 2 + rnd(3);
    return (gx, gz) => {
      const dx = gx - cx, dz = gz - cz, a = Math.atan2(dz, dx);
      const rr = r * (0.82 + 0.2 * Math.sin(a * k + ph)) + rough * (nz(gx, gz) - 0.5);
      return Math.hypot(dx, dz) - rr;        // < 0 inside, else pixels beyond the edge
    };
  }
  function angDiff(a, b) { let d = a - b; while (d > Math.PI) d -= 6.283; while (d < -Math.PI) d += 6.283; return Math.abs(d); }
  function stampTerrace(h, lv, trap, cx, cz, r) {
    const sd = blobShape(cx, cz, r, 5);
    const stairA = Math.random() * 6.283, half = 0.3 + Math.random() * 0.25;
    const R = Math.ceil(r * 1.3 + 8);
    for (let gz = Math.max(1, cz - R); gz <= Math.min(N - 2, cz + R); gz++) {
      for (let gx = Math.max(1, cx - R); gx <= Math.min(N - 2, cx + R); gx++) {
        const i = idx(gx, gz), d = sd(gx, gz);
        if (d >= 4) continue;
        const stair = angDiff(Math.atan2(gz - cz, gx - cx), stairA) < half;
        trap[i] = 0;
        if (d < 0) { h[i] = 2; lv[i] = 0; }                // the mesa top
        else h[i] = stair ? 1 : 0;                          // stair step, or the foot of the cliff
        if (stair) lv[i] = 0;
      }
    }
  }
  function stampSinkhole(h, lv, trap, cx, cz, r, sealed) {
    const sd = blobShape(cx, cz, r, 4);
    const stairA = Math.random() * 6.283, half = 0.35 + Math.random() * 0.2;
    const R = Math.ceil(r * 1.3 + 9);
    for (let gz = Math.max(1, cz - R); gz <= Math.min(N - 2, cz + R); gz++) {
      for (let gx = Math.max(1, cx - R); gx <= Math.min(N - 2, cx + R); gx++) {
        const i = idx(gx, gz), d = sd(gx, gz);
        if (d >= 7) continue;
        const stair = !sealed && angDiff(Math.atan2(gz - cz, gx - cx), stairA) < half;
        trap[i] = 0;
        if (d < -4) { h[i] = 0; if (sealed) { lv[i] = 0; trap[i] = 1; } }   // basin floor
        else if (d < 0) { h[i] = stair ? 1 : 0; if (sealed || stair) lv[i] = 0; if (sealed) trap[i] = 1; }
        else if (d < 4) { h[i] = 2; lv[i] = 0; }            // the rim
        else { h[i] = 1; lv[i] = 0; }                       // outer slope up to the rim
      }
    }
  }
  const CLIFFS = {   // [terraces, sinkholes] per layout
    LANDSCAPE: [2, 2], CANYON: [1, 1], RUINS: [1, 2], MAZE: [0, 1],
  };
  function stampCliffs(h, lv, trap, pick, avoid) {
    const [nt, ns] = CLIFFS[pick] || [0, 0];
    const placed = [];
    const spot = (r) => {
      for (let t = 0; t < 60; t++) {
        const m = r + 10;
        const cx = m + rnd(N - 2 * m), cz = m + rnd(N - 2 * m);
        const x = cOf(cx), z = cOf(cz);
        // never drop a sinkhole or mesa right on top of a hunter
        if (avoid.some((p) => Math.hypot(p.x - x, p.z - z) < (r + 10) * CELL + 3)) continue;
        if (placed.some((o) => Math.hypot(o.cx - cx, o.cz - cz) < o.r + r + 18)) continue;
        placed.push({ cx, cz, r });
        return { cx, cz };
      }
      return null;
    };
    for (let k = 0; k < nt; k++) { const r = 10 + rnd(8), s = spot(r); if (s) stampTerrace(h, lv, trap, s.cx, s.cz, r); }
    for (let k = 0; k < ns; k++) { const r = 9 + rnd(6), s = spot(r); if (s) stampSinkhole(h, lv, trap, s.cx, s.cz, r, Math.random() < 0.45); }
  }

  // ---------- connectivity ----------
  // A pixel is "standable" if a body centred on it fits: no wall or cliff
  // (2+ levels up) in its 3×3. Movement is one-way: step up one level, or
  // drop any amount (stepping off a ledge lands you a pixel further out).
  //  * Every sizeable standable area must be reachable from the hunter.
  //  * From everywhere you can reach you must be able to get back out —
  //    except inside a sealed sinkhole, which is a trap on purpose.
  // Areas that break either rule are joined by a 3-wide two-way ramp.
  function standMask(h, S) {
    for (let i = 0; i < NC; i++) {
      S[i] = 0;
      const hi = h[i];
      if (hi >= WALL) continue;
      const ix = i % N, iz = (i / N) | 0;
      if (ix === 0 || iz === 0 || ix === N - 1 || iz === N - 1) continue;
      let ok = 1;
      for (let dz = -1; dz <= 1 && ok; dz++) for (let dx = -1; dx <= 1; dx++) {
        const v = h[i + dz * N + dx];
        if (v >= WALL || v > hi + 1) { ok = 0; break; }
      }
      S[i] = ok;
    }
  }
  T.standMask = standMask;
  const DIR4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  function moveTo(h, S, a, dx, dz) {
    const ax = a % N, az = (a / N) | 0, bx = ax + dx, bz = az + dz;
    if (bx < 0 || bz < 0 || bx >= N || bz >= N) return -1;
    const b = bz * N + bx, hb = h[b];
    if (hb >= WALL) return -1;
    if (S[b] && hb - h[a] <= 1) return b;
    if (hb < h[a]) {                         // off the ledge: land one pixel out
      const cx = bx + dx, cz = bz + dz;
      if (cx < 0 || cz < 0 || cx >= N || cz >= N) return -1;
      const c = cz * N + cx;
      if (S[c] && h[c] < h[a]) return c;
    }
    return -1;
  }
  T.moveTo = moveTo;
  // join pocket `id` (cells with comp[i] === id) to the cells in `target`
  function carve(h, comp, id, target, q, prev) {
    prev.fill(-2);
    let qh = 0, qt = 0, hit = -1;
    for (let i = 0; i < NC; i++) if (comp[i] === id) { prev[i] = -1; q[qt++] = i; }
    while (qh < qt && hit < 0) {
      const a = q[qh++];
      nb4(a, NBC);
      for (let k = 0; k < 4; k++) {
        const b = NBC[k];
        if (b < 0 || prev[b] !== -2) continue;
        prev[b] = a;
        if (target[b]) { hit = b; break; }
        q[qt++] = b;
      }
    }
    if (hit < 0) return;
    const path = [];
    for (let c = hit; c >= 0; c = prev[c]) path.push(c);
    const La = h[path[0]], Lc = h[path[path.length - 1]];
    const ramp = new Int8Array(path.length);
    ramp[0] = La;
    for (let k = 1; k < path.length; k++) {
      const want = Math.round(La + (Lc - La) * k / Math.max(1, path.length - 1));
      ramp[k] = Math.max(ramp[k - 1] - 1, Math.min(ramp[k - 1] + 1, want));
    }
    // 3-wide band: nothing beside the path may stand above it
    const band = new Map();
    path.forEach((c, k) => {
      const cx = c % N, cz = (c / N) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, z = cz + dz;
        if (x < 0 || z < 0 || x >= N || z >= N) continue;
        const j = idx(x, z);
        band.set(j, band.has(j) ? Math.min(band.get(j), ramp[k]) : ramp[k]);
      }
    });
    band.forEach((v, j) => { if (!locked[j] && h[j] > v) h[j] = v; });
    path.forEach((c, k) => { if (!locked[c]) h[c] = ramp[k]; });
  }
  // group cells passing `want(i)` into pockets (|dh| <= 1 neighbours); return ids of big ones
  function pockets(h, comp, q, want, minSize) {
    comp.fill(-1);
    const big = [];
    for (let i = 0; i < NC; i++) {
      if (!want(i) || comp[i] >= 0) continue;
      let h0 = 0, t0 = 0;
      comp[i] = i; q[t0++] = i;
      while (h0 < t0) {
        const a = q[h0++];
        nb4(a, NBB);
        for (let k = 0; k < 4; k++) {
          const b = NBB[k];
          if (b < 0 || comp[b] >= 0 || !want(b) || Math.abs(h[b] - h[a]) > 1) continue;
          comp[b] = i; q[t0++] = b;
        }
      }
      if (t0 >= minSize) big.push(i);
    }
    return big;
  }
  function connect(h, seedPos, trap) {
    const S = new Uint8Array(NC), reach = new Uint8Array(NC), esc = new Uint8Array(NC);
    const comp = new Int32Array(NC), q = new Int32Array(NC), prev = new Int32Array(NC);
    const sx = seedPos ? seedPos.x : 0, sz = seedPos ? seedPos.z : 0;
    for (let pass = 0; pass <= 40; pass++) {
      standMask(h, S);
      let seed = -1, bd = INF;
      for (let i = 0; i < NC; i++) {
        if (!S[i]) continue;
        const d = (cOf(i % N) - sx) ** 2 + (cOf((i / N) | 0) - sz) ** 2;
        if (d < bd) { bd = d; seed = i; }
      }
      reach.fill(0); esc.fill(0);
      if (seed < 0) return { reach, esc };
      // forward: everywhere the hunter can get to
      let qh = 0, qt = 0;
      reach[seed] = 1; q[qt++] = seed;
      while (qh < qt) {
        const a = q[qh++];
        for (const [dx, dz] of DIR4) {
          const t = moveTo(h, S, a, dx, dz);
          if (t >= 0 && !reach[t]) { reach[t] = 1; q[qt++] = t; }
        }
      }
      // backward: every cell from which the hunter's spot can be reached again
      qh = 0; qt = 0;
      esc[seed] = 1; q[qt++] = seed;
      while (qh < qt) {
        const y = q[qh++], yx = y % N, yz = (y / N) | 0;
        for (const [dx, dz] of DIR4) {
          for (let s = 1; s <= 2; s++) {
            const ax = yx - dx * s, az = yz - dz * s;
            if (ax < 0 || az < 0 || ax >= N || az >= N) continue;
            const a = az * N + ax;
            if (esc[a] || !S[a]) continue;
            if (moveTo(h, S, a, dx, dz) === y) { esc[a] = 1; q[qt++] = a; }
          }
        }
      }
      if (pass === 40) return { reach, esc };
      // pockets you can't get to at all
      let big = pockets(h, comp, q, (i) => S[i] && !reach[i], 10);
      if (big.length) { for (const id of big) carve(h, comp, id, reach, q, prev); continue; }
      // pockets you can fall into but never leave (sealed sinkholes excepted)
      big = pockets(h, comp, q, (i) => reach[i] && !esc[i] && !(trap && trap[i]), 1);
      if (!big.length) return { reach, esc };
      for (const id of big) carve(h, comp, id, esc, q, prev);
    }
    return { reach, esc };
  }
  function pickLayout(name) {
    if (name) return name;
    const pool = T.layoutNames.filter((n) => n !== T.lastLayout);
    return pool[rnd(pool.length)];
  }
  // One level is two voxels tall. Along some ledges the edge pixel drops half a
  // level (one voxel), making a little stair you can walk up; the rest stay
  // two-voxel ledges you have to jump. Same on every PC (no randomness).
  function hash2(x, z) { let n = (x * 374761393 + z * 668265263) | 0; n = (n ^ (n >>> 13)) * 1274126177 | 0; return ((n ^ (n >>> 16)) >>> 0) / 4294967296; }
  function stairNoise(gx, gz) {
    const S = 5, x = gx / S, z = gz / S, x0 = Math.floor(x), z0 = Math.floor(z), fx = x - x0, fz = z - z0;
    const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
    const a = hash2(x0, z0), b = hash2(x0 + 1, z0), c = hash2(x0, z0 + 1), d = hash2(x0 + 1, z0 + 1);
    return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sz;
  }
  function computeFine() {
    for (let i = 0; i < NC; i++) {
      const L = tgt[i];
      fine[i] = L;
      if (L < 1 || L >= WALL) continue;
      const gx = i % N, gz = (i / N) | 0;
      if (gx === 0 || gz === 0 || gx === N - 1 || gz === N - 1) continue;
      let lower = false, cliff = false;
      for (const j of [i - 1, i + 1, i - N, i + N]) {
        const v = tgt[j];
        if (v === L - 1) lower = true;
        else if (v < L - 1) cliff = true;
      }
      if (lower && !cliff && stairNoise(gx, gz) > 0.5) fine[i] = L - 0.5;
    }
  }
  function finish(h, lv, con, trap) {
    for (let i = 0; i < NC; i++) if (h[i] >= WALL) lv[i] = 0;
    tgt.set(h); lavaNext.set(lv); computeFine();
    reachNext = con.reach; escNext = con.esc;
    // a "trap" pixel only counts if you really can't climb out of it
    for (let i = 0; i < NC; i++) trapZone[i] = trap[i] && con.reach[i] && !con.esc[i] ? 1 : 0;
    // cells the coming shift changes: only these pulse while warning
    const list = [];
    for (let i = 0; i < NC; i++) if (fine[i] !== cur[i] || lavaNext[i] !== lava[i]) list.push(i);
    warnList = Int32Array.from(list);
  }

  // Full re-form between waves. No safe cells: walls may rise under hunters
  // (crush) and lava may form under them — the warning gives time to move.
  // avoid = hunter positions (clefts open far from them).
  T.generate = function (round, avoid, name) {
    const pick = pickLayout(name);
    locked.fill(0);
    const out = LAYOUTS[pick](round || 1);
    const h = out.h, lv = out.lava, trap = new Uint8Array(NC);
    stampCliffs(h, lv, trap, pick, avoid || []);
    const con = connect(h, avoid && avoid[0], trap);
    for (let i = 0; i < NC; i++) if (h[i] >= WALL) lv[i] = 0;
    // clefts open where the horde can actually get out and reach you
    const ok = new Uint8Array(NC);
    for (let i = 0; i < NC; i++) ok[i] = con.reach[i] && con.esc[i] ? 1 : 0;
    pendingClefts = chooseClefts(h, lv, ok, avoid || [], Math.min(MAX_CLEFTS, 3 + Math.floor((round || 1) / 4)));
    finish(h, lv, con, trap);
    T.layoutName = pick; T.lastLayout = pick;
    return pick;
  };

  // Aftershock: only a ragged disc around (cx,cz) re-forms. Open clefts stay put.
  // (It also breaks open any sealed sinkhole it hits: that's the way out.)
  T.generateLocal = function (round, cx, cz, radius, avoid) {
    const out = LAYOUTS[pickLayout()](round || 1);
    const h = new Uint8Array(NC), lv = new Uint8Array(NC), trap = new Uint8Array(NC);
    const edge = noise(6);
    for (let i = 0; i < NC; i++) {
      h[i] = Math.round(cur[i]); lv[i] = lava[i]; trap[i] = trapZone[i];
      if (locked[i]) continue;
      const gx = i % N, gz = (i / N) | 0;
      const d = Math.hypot(cOf(gx) - cx, cOf(gz) - cz);
      if (d <= radius * (0.75 + 0.5 * edge(gx, gz))) { h[i] = out.h[i]; lv[i] = out.lava[i]; trap[i] = 0; }
    }
    const con = connect(h, avoid && avoid[0], trap);
    pendingClefts = null;
    finish(h, lv, con, trap);
  };

  function settled() {
    for (let i = 0; i < NC; i++) cur[i] = fine[i];
    lava.set(lavaNext);
    rebuildLavaList();
    T.state = 'idle';
    if (pendingClefts) { openClefts(pendingClefts); pendingClefts = null; }
    writeMatrices(); writeColors(0);
    T.flowDirty = true;
  }
  T.applyNow = settled;

  // ---------- co-op sync ----------
  // The host generates; guests just replay. A shift is packed small:
  // heights 2 bits per pixel, lava 1 bit, base64 (~6 KB for the whole arena).
  function pack(src, bits) {
    const per = 8 / bits, out = new Uint8Array(Math.ceil(NC / per));
    for (let i = 0; i < NC; i++) out[(i / per) | 0] |= (src[i] & ((1 << bits) - 1)) << ((i % per) * bits);
    let s = ''; for (let i = 0; i < out.length; i++) s += String.fromCharCode(out[i]);
    return btoa(s);
  }
  function unpack(b64, bits, dst) {
    const s = atob(b64), per = 8 / bits;
    for (let i = 0; i < NC; i++) dst[i] = (s.charCodeAt((i / per) | 0) >> ((i % per) * bits)) & ((1 << bits) - 1);
  }
  // what the host sends after generate() / generateLocal()
  T.exportShift = function () {
    return { h: pack(tgt, 2), lv: pack(lavaNext, 1), cl: pendingClefts ? pendingClefts.slice() : null,
      open: T.clefts.map((c) => c.i), name: T.layoutName };
  };
  // guest side: take the host's layout and play it (warn + rise, or at once)
  T.importShift = function (d, kind, now) {
    if (!T.active || !d) return;
    const h = new Uint8Array(NC), lv = new Uint8Array(NC);
    unpack(d.h, 2, h); unpack(d.lv, 1, lv);
    if (T.state !== 'idle') settled();         // finish anything half-played
    tgt.set(h); lavaNext.set(lv); computeFine();
    // a shift brings its own new clefts; an instant load copies the ones already open
    pendingClefts = d.cl || (now && d.open && d.open.length ? d.open.slice() : null);
    if (d.name) { T.layoutName = d.name; T.lastLayout = d.name; }
    const list = [];
    for (let i = 0; i < NC; i++) if (fine[i] !== cur[i] || lavaNext[i] !== lava[i]) list.push(i);
    warnList = Int32Array.from(list);
    if (now) settled();
    else T.beginShift(kind);
  };

  T.beginShift = function (kind) {
    from.set(cur);
    T.kind = kind || 'full';
    T.warnDur = T.kind === 'local' ? 1.6 : 2.0;
    T.riseDur = T.kind === 'local' ? 1.0 : 1.4;
    T.state = 'warn';
    T.t = 0;
    T.shiftId++;
    writeColors(1);
  };

  function easeOutBack(x) {
    const c1 = 1.4, c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }
  T.update = function (dt) {
    if (!T.active) return;
    const time = performance.now() * 0.001;
    // clefts: open up, pulse, settle spawn flashes back down
    for (const c of T.clefts) {
      c.open = Math.min(1, c.open + dt * 1.6);
      const s = 0.01 + c.open * 0.99;
      c.group.scale.set(s, 1, s);
      c.group.position.y = cur[c.i] * STEP + 0.02;
      const base = (1.5 + Math.sin(time * 4 + c.i) * 0.5) * c.open;
      if (c.light.intensity > base + 0.05) c.light.intensity += (base - c.light.intensity) * Math.min(1, dt * 4);
      else c.light.intensity = base;
    }
    animateLava(time);
    if (T.state === 'idle') return;
    T.t += dt;
    if (T.state === 'warn') {
      pulseWarn(0.5 + 0.5 * Math.sin(T.t * (T.kind === 'local' ? 18 : 14)));
      if (T.t >= T.warnDur) {
        T.state = 'rise'; T.t = 0;
        if (T.kind === 'full') closeClefts();
        writeColors(0);
        if (T.onRise) T.onRise(T.kind);
      }
    } else if (T.state === 'rise') {
      const ph = Math.min(1, T.t / T.riseDur);
      const e = easeOutBack(ph);
      for (let k = 0; k < warnList.length; k++) {
        const i = warnList[k];
        cur[i] = Math.max(0, from[i] + (fine[i] - from[i]) * e);
      }
      writeMatrices();
      if (ph >= 1) {
        settled();
        if (T.onDone) T.onDone(T.kind);
      }
    }
  };

  // ---------- flow field (zombies path toward the nearest hunter) ----------
  // Costs are per pixel. Zombies like open ground and flat paths, but lava
  // barely registers with them: they'll wade straight through it (and burn).
  const LV = new Int8Array(NC), WK = new Uint8Array(NC), PEN = new Float32Array(NC);
  const SM = new Uint8Array(NC);
  const HC = new Int32Array(NC * 8), HD = new Float32Array(NC * 8);
  let hn = 0;
  function hpush(c, d) {
    let k = hn++;
    HC[k] = c; HD[k] = d;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (HD[p] <= HD[k]) break;
      const tc = HC[p]; HC[p] = HC[k]; HC[k] = tc;
      const td = HD[p]; HD[p] = HD[k]; HD[k] = td;
      k = p;
    }
  }
  function hpop() {
    const top = HC[0];
    hn--;
    if (hn > 0) {
      HC[0] = HC[hn]; HD[0] = HD[hn];
      let c = 0;
      for (;;) {
        const l = c * 2 + 1, r = l + 1;
        let m = c;
        if (l < hn && HD[l] < HD[m]) m = l;
        if (r < hn && HD[r] < HD[m]) m = r;
        if (m === c) break;
        const tc = HC[m]; HC[m] = HC[c]; HC[c] = tc;
        const td = HD[m]; HD[m] = HD[c]; HD[c] = td;
        c = m;
      }
    }
    return top;
  }
  const DIRS = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]];
  function canStep(a, b) { return WK[b] && LV[b] - LV[a] <= 1; }
  function stepOK(a, dx, dz) {
    const ax = a % N, az = (a / N) | 0;
    const bx = ax + dx, bz = az + dz;
    if (bx < 0 || bz < 0 || bx >= N || bz >= N) return -1;
    const b = bz * N + bx;
    if (!canStep(a, b)) return -1;
    if (dx !== 0 && dz !== 0) {
      if (!canStep(a, az * N + bx) || !canStep(a, bz * N + ax)) return -1;
    }
    return b;
  }
  function edgeCost(a, b, base) { return base + (LV[b] > LV[a] ? 1.5 : 0) + PEN[b] + (lava[b] ? 0.4 : 0); }

  let lastKey = '', flowAge = 0;
  T.flowDirty = true;
  T.updateFlow = function (targets, dt) {
    if (!T.active || T.state === 'rise') return;
    flowAge += dt || 0;
    const cells = targets.map((p) => cellOf(p.x, p.z)).filter((i) => walkable(i));
    const key = cells.join(',');
    if (!T.flowDirty && (key === lastKey || flowAge < 0.25) && flowAge < 1) return;
    T.flowDirty = false; lastKey = key; flowAge = 0;
    for (let i = 0; i < NC; i++) { LV[i] = Math.round(cur[i]); WK[i] = cur[i] <= 2.5 ? 1 : 0; }
    standMask(LV, SM);
    for (let i = 0; i < NC; i++) PEN[i] = SM[i] ? 0 : 2.5;   // hug-the-wall pixels cost more
    dist.fill(INF);
    hn = 0;
    for (const c of cells) { dist[c] = 0; hpush(c, 0); }
    while (hn > 0) {
      const d0 = HD[0];
      const b = hpop();
      if (d0 > dist[b]) continue;
      const bx = b % N, bz = (b / N) | 0;
      for (let k = 0; k < 8; k++) {
        const dx = DIRS[k][0], dz = DIRS[k][1];
        const ax = bx - dx, az = bz - dz;
        if (ax < 0 || az < 0 || ax >= N || az >= N) continue;
        const a = az * N + ax;
        if (!WK[a]) continue;
        if (stepOK(a, dx, dz) !== b) continue;
        const nd = dist[b] + edgeCost(a, b, DIRS[k][2]);
        if (nd < dist[a] && hn < HC.length) { dist[a] = nd; hpush(a, nd); }
      }
    }
  };

  // Direction to walk: follow the field a few pixels ahead for a smooth line.
  // null = close enough (or no field): chase the hunter directly.
  T.steer = function (x, z) {
    if (!T.active || T.state === 'rise') return null;
    const a = cellOf(x, z);
    if (!(dist[a] < INF) || dist[a] < 3) return null;
    let c = a;
    for (let s = 0; s < 4; s++) {
      let best = -1, bd = dist[c];
      for (let k = 0; k < 8; k++) {
        const b = stepOK(c, DIRS[k][0], DIRS[k][1]);
        if (b < 0) continue;
        if (dist[b] < bd) { bd = dist[b]; best = b; }
      }
      if (best < 0) break;
      c = best;
      if (dist[c] < 1) break;
    }
    if (c === a) return null;
    const tx = cOf(c % N) - x, tz = cOf((c / N) | 0) - z;
    const l = Math.hypot(tx, tz) || 1;
    return { x: tx / l, z: tz / l };
  };
  T.flowDist = dist;

  return T;
};
})();
