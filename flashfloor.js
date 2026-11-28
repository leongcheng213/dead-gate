/* DEAD GATE — Flash Floor (prototype v2).
   The arena floor is a grid of light tiles. Each wave runs ONE pattern for
   its whole length, so you learn it and get better at it:
     RED    danger: burns hunters (unless mid-jump) and zombies (always)
     GREEN  safe: a little healing while you stand on it
     BLUE   (collect waves only) objective tiles: step on every one to clear
   Patterns (constant speeds; each is shown dimmed before it goes live):
     SWEEP    full-width lines gliding back and forth — jump them
     ZIGZAG   marching stair-step stripes
     FLOOD    nearly all red; drifting green islands are safe
     SHUFFLE  a still red/green layout that re-rolls every few seconds; the
              next layout flickers in first, so get to the new green in time
   Exposes window.DGFlash(opts). main.js wires it in. */
(function () {
'use strict';
if (!window.THREE) return;
const THREE = window.THREE;

window.DGFlash = function (opts) {
  const HALF = opts.half;
  const TILE = 1;
  const N = Math.round(HALF * 2 / TILE);
  const NC = N * N;
  const PREVIEW = 1.6;          // seconds the wave's pattern shows dimmed before it bites

  const OFF = 0, RED = 1, GREEN = 2, PRE = 3, BLUE = 4, PREGREEN = 5;
  const cell = new Uint8Array(NC);      // what each tile is this frame
  const shown = new Int16Array(NC).fill(-1);
  const blue = new Uint8Array(NC);      // objective tiles still to collect
  const blue0 = new Uint8Array(NC);     // ...as placed at the start of the wave

  const F = {
    TILE, N, active: false,
    phase: 'idle',          // idle (calm floor) | preview | live
    pattern: null, name: '', tier: 1, t: 0,
    mesh: null,
  };

  function gOf(v) { return Math.max(0, Math.min(N - 1, Math.floor((v + HALF) / TILE))); }
  function cOf(g) { return -HALF + (g + 0.5) * TILE; }
  function idx(gx, gz) { return gz * N + gx; }
  function cellOf(x, z) { return idx(gOf(x), gOf(z)); }
  F.cellOf = cellOf;
  F.cellCenter = (i) => ({ x: cOf(i % N), z: cOf((i / N) | 0) });

  // ---------- look ----------
  const COL = [];
  COL[OFF] = new THREE.Color(0x0d131b);
  COL[RED] = new THREE.Color(0xff3a1a);
  COL[GREEN] = new THREE.Color(0x3dff8e);
  COL[PRE] = new THREE.Color(0x5e1d12);
  COL[BLUE] = new THREE.Color(0x6cd0ff);
  COL[PREGREEN] = new THREE.Color(0x1d6a44);
  const tmpC = new THREE.Color();
  function tileTexture() {
    const S = 32;
    const cv = document.createElement('canvas'); cv.width = cv.height = S;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, S, S);
    cx.fillStyle = 'rgba(0,0,0,0.35)'; cx.fillRect(0, 0, S, 2); cx.fillRect(0, 0, 2, S);
    cx.fillRect(0, S - 2, S, 2); cx.fillRect(S - 2, 0, 2, S);
    cx.fillStyle = 'rgba(255,255,255,0.25)'; cx.fillRect(4, 4, S - 8, 3);
    const t = new THREE.CanvasTexture(cv);
    t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestFilter;
    return t;
  }

  // a light beam over each blue objective tile, so you can find them across the arena
  let group0 = null;
  const beams = new Map();
  const beamGeo = new THREE.CylinderGeometry(0.32, 0.45, 6, 10, 1, true);
  const beamMat = new THREE.MeshBasicMaterial({ color: 0x4ab8ff, transparent: true, opacity: 0.35,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  function addBeam(i) {
    const b = new THREE.Mesh(beamGeo, beamMat);
    b.position.set(cOf(i % N), 3, cOf((i / N) | 0));
    group0.add(b); beams.set(i, b);
  }
  function dropBeam(i) { const b = beams.get(i); if (b) { group0.remove(b); beams.delete(i); } }
  function clearBeams() { for (const i of [...beams.keys()]) dropBeam(i); }

  F.build = function (group) {
    group0 = group; beams.clear();
    F.active = true;
    F.phase = 'idle'; F.pattern = null; F.t = 0;
    cell.fill(OFF); shown.fill(-1); blue.fill(0);
    const base = new THREE.Mesh(new THREE.PlaneGeometry(HALF * 2 + 8, HALF * 2 + 8),
      new THREE.MeshBasicMaterial({ color: 0x030406 }));
    base.rotation.x = -Math.PI / 2; base.position.y = -0.01;
    group.add(base);
    const geo = new THREE.PlaneGeometry(TILE * 0.9, TILE * 0.9);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, map: tileTexture() });
    const mesh = new THREE.InstancedMesh(geo, mat, NC);
    const m = new THREE.Matrix4();
    for (let i = 0; i < NC; i++) { m.makeTranslation(cOf(i % N), 0.012, cOf((i / N) | 0)); mesh.setMatrixAt(i, m); }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = false;
    F.mesh = mesh;
    group.add(mesh);
    for (let i = 0; i < NC; i++) mesh.setColorAt(i, COL[OFF]);
    mesh.instanceColor.needsUpdate = true;
  };

  // ---------- patterns ----------
  // Each returns { at(gx, gz, t) -> RED | GREEN | OFF, next?(gx, gz, t) }.
  // t counts from the start of the wave's preview, so the preview shows
  // exactly where things will be when they go live. `next` (optional) says
  // what a tile is about to become — the flicker warning.
  // Seeded randomness: the host picks a seed per wave and sends it, so every
  // screen in co-op builds the exact same pattern, layouts and blue tiles.
  function mulberry(a) {
    a >>>= 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  let R = Math.random, seed0 = 1;
  const rnd = (n) => Math.floor(R() * n);
  const pingpong = (x, len) => { const p = ((x % (2 * len)) + 2 * len) % (2 * len); return p < len ? p : 2 * len - p; };
  function noise(scale, rng) {
    rng = rng || R;
    const cw = Math.ceil(N / scale) + 2;
    const g = new Float32Array(cw * cw);
    for (let k = 0; k < g.length; k++) g[k] = rng();
    const s = (u) => u * u * (3 - 2 * u);
    return (gx, gz) => {
      const fx = gx / scale, fz = gz / scale, ix = Math.floor(fx), iz = Math.floor(fz);
      const tx = s(fx - ix), tz = s(fz - iz);
      const a = g[iz * cw + ix], b = g[iz * cw + ix + 1], c = g[(iz + 1) * cw + ix], d = g[(iz + 1) * cw + ix + 1];
      return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
    };
  }
  // drifting square pads that bounce off the arena edges
  function pads(count, size, speed, near) {
    const out = [];
    for (let k = 0; k < count; k++) {
      let x0 = 2 + R() * (N - size - 4), z0 = 2 + R() * (N - size - 4);
      if (near && near[k]) { x0 = gOf(near[k].x) - size / 2; z0 = gOf(near[k].z) - size / 2; }
      const a = R() * 6.283;
      out.push({ x0, z0, vx: Math.cos(a) * speed, vz: Math.sin(a) * speed, size });
    }
    return out;
  }
  function padHit(list, gx, gz, t) {
    for (const p of list) {
      const span = N - p.size;
      const x = pingpong(p.x0 + p.vx * t, span), z = pingpong(p.z0 + p.vz * t, span);
      if (gx >= Math.floor(x) && gx < Math.floor(x) + p.size && gz >= Math.floor(z) && gz < Math.floor(z) + p.size) return true;
    }
    return false;
  }

  const PATTERNS = {
    SWEEP(tier, spd) {
      const n = tier === 1 ? 2 : tier === 2 ? 3 : 4;
      const lines = [];
      for (let k = 0; k < n; k++) {
        const w = tier === 3 && k >= 2 ? 2 : 1;
        lines.push({
          axis: k % 2 === 0 ? (R() < 0.5 ? 'x' : 'z') : null,
          p0: R() * (N - w), v: (3.6 + tier * 0.7 + R()) * spd * (R() < 0.5 ? -1 : 1), w,
        });
      }
      for (let k = 1; k < n; k++) if (!lines[k].axis) lines[k].axis = lines[k - 1].axis === 'x' ? 'z' : 'x';
      const safe = pads(2, 3, 1.2 * spd);
      return {
        at(gx, gz, t) {
          for (const L of lines) {
            const p = pingpong(L.p0 + L.v * t, N - L.w);
            const g = L.axis === 'x' ? gx : gz;
            if (g >= Math.floor(p) && g < Math.floor(p) + L.w) return RED;
          }
          return padHit(safe, gx, gz, t) ? GREEN : OFF;
        },
      };
    },
    ZIGZAG(tier, spd) {
      const spacing = tier === 1 ? 14 : tier === 2 ? 11 : 8;
      const w = tier === 3 ? 2 : 1;
      const v = (2.2 + tier * 0.5) * spd;
      const A = 2 + rnd(2);
      const dir = rnd(4);   // which way the stripes march
      const safe = pads(tier === 3 ? 1 : 2, 3, 1.0 * spd);
      return {
        at(gx, gz, t) {
          let along, cross;
          if (dir === 0) { along = gz; cross = gx; } else if (dir === 1) { along = N - 1 - gz; cross = gx; }
          else if (dir === 2) { along = gx; cross = gz; } else { along = N - 1 - gx; cross = gz; }
          const off = Math.round(pingpong(cross, A));                // the stair-step
          const u = along - off - v * t;
          const m = ((u % spacing) + spacing) % spacing;
          if (m < w) return RED;
          return padHit(safe, gx, gz, t) ? GREEN : OFF;
        },
      };
    },
    FLOOD(tier, spd, hunters) {
      const count = tier === 1 ? 6 : tier === 2 ? 5 : 4;
      const size = tier === 1 ? 6 : tier === 2 ? 5 : 4;
      // the first islands start under the hunters, so the flood is always survivable
      const isl = pads(count, size, (0.8 + tier * 0.25) * spd, hunters);
      return { at(gx, gz, t) { return padHit(isl, gx, gz, t) ? GREEN : RED; } };
    },
    // still layout of red with green patches; re-rolls every `period` seconds.
    // For the last `warn` seconds the next layout flickers through.
    SHUFFLE(tier, spd) {
      const period = (tier === 1 ? 10 : tier === 2 ? 7.5 : 5) / Math.min(1.25, spd);
      const warn = tier === 1 ? 2.2 : tier === 2 ? 1.8 : 1.4;
      const share = tier === 1 ? 0.36 : tier === 2 ? 0.28 : 0.2;
      const cache = new Map();
      const layout = (k) => {
        if (cache.has(k)) return cache.get(k);
        const rk = mulberry(seed0 ^ Math.imul(k + 1, 0x9E3779B1));
        const a = noise(7 + rk() * 3, rk), b = noise(3, rk);
        const f = new Float32Array(NC);
        for (let i = 0; i < NC; i++) f[i] = 0.75 * a(i % N, (i / N) | 0) + 0.25 * b(i % N, (i / N) | 0);
        const order = Array.from({ length: NC }, (_, i) => i).sort((p, q) => f[q] - f[p]);
        const g = new Uint8Array(NC);
        for (let j = 0; j < Math.round(share * NC); j++) g[order[j]] = 1;
        // collect waves: every blue tile still waiting sits in a green patch,
        // so a target is never marooned in the middle of the red
        for (let i = 0; i < NC; i++) {
          if (!blue0[i]) continue;
          const bx = i % N, bz = (i / N) | 0;
          for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
            const x = bx + dx, z = bz + dz;
            if (x >= 0 && z >= 0 && x < N && z < N && Math.abs(dx) + Math.abs(dz) <= 3) g[z * N + x] = 1;
          }
        }
        cache.set(k, g);
        for (const key of cache.keys()) if (key < k - 1) cache.delete(key);
        return g;
      };
      return {
        period, warn,
        at(gx, gz, t) { return layout(Math.floor(t / period))[gz * N + gx] ? GREEN : RED; },
        next(gx, gz, t) {
          if (t % period < period - warn) return -1;
          return layout(Math.floor(t / period) + 1)[gz * N + gx] ? GREEN : RED;
        },
      };
    },
  };
  F.patternNames = Object.keys(PATTERNS);

  // ---------- the wave plan ----------
  // Round 1 is always SWEEP, then the patterns rotate in a shuffled order so
  // you never get the same one twice in a row. Every third wave (not boss
  // waves) is a COLLECT wave: step on every blue tile instead of clearing
  // the horde. Collect waves never use FLOOD: you'd just stand on an island
  // waiting for it to drift over each target.
  const COLLECT_OK = ['SWEEP', 'ZIGZAG', 'SHUFFLE'];
  let order = [], round = 1, lastName = '';
  function pickName(r, collect) {
    if (r === 1) return 'SWEEP';
    if (!order.some((n) => n !== lastName)) order = F.patternNames.slice().sort(() => R() - 0.5);
    const ok = (n) => n !== lastName && (!collect || COLLECT_OK.includes(n));
    const k = order.findIndex(ok);
    if (k >= 0) return order.splice(k, 1)[0];
    // only FLOOD left in this rotation: pick another (not a repeat) for the collect wave
    const alt = COLLECT_OK.filter((n) => n !== lastName);
    return alt[rnd(alt.length)];
  }
  F.tierFor = (r) => Math.max(1, Math.min(3, 1 + Math.floor((r - 1) / 3)));
  F.startWave = function (r, hunters, seed, forceName) {
    round = r || 1;
    seed0 = (seed === undefined ? (Math.random() * 4294967296) >>> 0 : seed >>> 0);
    R = mulberry(seed0);
    F.tier = F.tierFor(round);
    const spd = Math.min(1.5, 1 + (round - 1) * 0.04);
    const collect = round % 3 === 2 && round % 10 !== 0;
    F.name = forceName || pickName(round, collect); lastName = F.name;
    R = mulberry(seed0);   // re-seed: host and guests build the pattern from the same point
    F.pattern = PATTERNS[F.name](F.tier, spd, hunters);
    F.phase = 'preview'; F.t = 0;
    // collect objective (placed before the pattern draws its first frame,
    // so SHUFFLE layouts can leave green room around every target)
    blue.fill(0); clearBeams();
    let total = 0;
    if (collect) {
      total = Math.min(14, 6 + Math.floor(round / 2));
      const placed = [];
      for (let tries = 0; tries < 400 && placed.length < total; tries++) {
        const gx = 3 + rnd(N - 6), gz = 3 + rnd(N - 6);
        // spread out, and not right under a hunter
        if (placed.some((p) => Math.abs(p[0] - gx) + Math.abs(p[1] - gz) < 9)) continue;
        if ((hunters || []).some((h) => Math.abs(gOf(h.x) - gx) + Math.abs(gOf(h.z) - gz) < 6)) continue;
        placed.push([gx, gz]); blue[idx(gx, gz)] = 1; addBeam(idx(gx, gz));
      }
      total = placed.length;
    }
    blue0.set(blue);
    F.collect = collect; F.total = total;
    return { name: F.name, tier: F.tier, collect, total, period: F.pattern.period, seed: seed0 };
  };
  F.stop = function () { F.phase = 'idle'; F.pattern = null; F.t = 0; blue.fill(0); clearBeams(); F.collect = false; };
  // co-op: the host lists the blue tiles still waiting; guests mirror it
  F.blueList = function () { const out = []; for (let i = 0; i < NC; i++) if (blue[i]) out.push(i); return out; };
  F.setBlues = function (list) {
    const keep = new Set(list || []);
    for (let i = 0; i < NC; i++) if (blue[i] && !keep.has(i)) { blue[i] = 0; dropBeam(i); }
  };
  F.bluesLeft = function () { let n = 0; for (let i = 0; i < NC; i++) n += blue[i]; return n; };
  // a hunter stepping on a blue tile collects it (true once per tile)
  F.collectAt = function (x, z) {
    const i = cellOf(x, z);
    if (blue[i]) { blue[i] = 0; dropBeam(i); return true; }
    return false;
  };

  // ---------- queries ----------
  F.isRed = (x, z) => cell[cellOf(x, z)] === RED;
  F.isGreen = (x, z) => cell[cellOf(x, z)] === GREEN;
  F.live = () => F.phase === 'live';

  // ---------- tick ----------
  F.update = function (dt, playing) {
    if (!F.active) return;
    const now = performance.now() * 0.001;
    if (playing && F.pattern) {
      F.t += dt;
      if (F.phase === 'preview' && F.t >= PREVIEW) F.phase = 'live';
    } else if (!playing && F.phase !== 'idle') F.stop();

    const pat = F.pattern, t = F.t, pre = F.phase === 'preview', on = pat && F.phase !== 'idle';
    const hasNext = on && !pre && pat.next;
    const flick = 0.55 + 0.45 * Math.sin(now * 22);
    const flip = Math.sin(now * 2 * Math.PI * 7) > 0;      // 7 Hz swap for SHUFFLE warnings
    const bpulse = 1 + 0.25 * Math.sin(now * 6);
    beamMat.opacity = 0.28 + 0.12 * Math.sin(now * 4);
    const idle = F.phase === 'idle';
    let dirty = false;
    for (let gz = 0; gz < N; gz++) {
      for (let gx = 0; gx < N; gx++) {
        const i = gz * N + gx;
        let s = on ? pat.at(gx, gz, t) : OFF;
        if (pre) s = s === RED ? PRE : s === GREEN ? PREGREEN : OFF;
        if (blue[i]) s = BLUE;
        cell[i] = s;
        let nx = -1;
        if (hasNext && s !== BLUE) { nx = pat.next(gx, gz, t); if (nx === s) nx = -1; }
        // paint: steady tiles only when they change; animated ones every frame
        if (nx >= 0) {
          // about to change: flicker between what it is and what it will be
          tmpC.copy(flip ? COL[nx] : COL[s]);
          if (flip) tmpC.multiplyScalar(0.85);
        } else if (s === PRE) tmpC.copy(COL[OFF]).lerp(COL[RED], 0.18 + 0.3 * flick);
        else if (s === PREGREEN) tmpC.copy(COL[OFF]).lerp(COL[GREEN], 0.25 + 0.25 * flick);
        else if (s === BLUE) tmpC.copy(COL[BLUE]).multiplyScalar(bpulse);
        else if (idle) {
          // between waves: a slow calm ripple so the floor still feels alive
          const w = 0.5 + 0.5 * Math.sin(now * 1.6 - Math.hypot(gx - N / 2, gz - N / 2) * 0.35);
          tmpC.copy(COL[OFF]).lerp(COL[GREEN], w * 0.12);
        } else {
          if (shown[i] !== s) { F.mesh.setColorAt(i, COL[s]); shown[i] = s; dirty = true; }
          continue;
        }
        F.mesh.setColorAt(i, tmpC);
        shown[i] = -1; dirty = true;
      }
    }
    if (dirty) F.mesh.instanceColor.needsUpdate = true;
  };

  return F;
};
})();
