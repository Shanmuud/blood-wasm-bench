// BLOODGLOW Fair JS engine: a hand-tuned, allocation-free mirror of bloodglow/src/main.blood,
// plus the ray table and scene presets both engines share.
//
// Inside the march only the throughput is rounded to f32, because it decides where a ray stops.
// Radiance accumulates in ordinary doubles, which V8 runs far faster than Math.fround chains,
// so `acc` stays within 1e-4 of the Blood engine and pixels within 1 RGBA step. Tonemapping and
// the brush round like the Blood code and are bit-exact for the same input planes.
// tests/verify_engine.mjs holds all of these. Change the two engines together.

export const W = 192;
export const H = 108;
export const PAD = 40;
export const STRIDE = W + PAD * 2;
export const TH = H + PAD * 2;
export const GRID_N = STRIDE * TH;
export const MAX_RAYS = 48;
export const MAX_STEPS = 40;
export const AIR_TRANS = 0.955;
export const WALL_TRANS = 0.0;
export const GLASS_TRANS = 0.78;

const f = Math.fround;
const CUTOFF = f(0.01);
const ALBEDO = f(0.45);

/** The `nRays * nSteps` grid offsets of one temporal phase (four phases rotate the rays). */
export function buildRayOffsets(nRays, nSteps, stride = STRIDE, phaseIndex = 0, outInt32Array) {
  const out = outInt32Array ?? new Int32Array(nRays * nSteps);
  const jitter = (phaseIndex & 3) * ((Math.PI * 2) / (nRays * 4));
  for (let r = 0; r < nRays; r++) {
    const angle = r * ((Math.PI * 2) / nRays) + jitter;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    for (let s = 0; s < nSteps; s++) {
      out[r * nSteps + s] = Math.round((s + 1) * sin) * stride + Math.round((s + 1) * cos);
    }
  }
  return out;
}

export function renderGiFrameJs(
  emitR, emitG, emitB, transCell,
  bounceR, bounceG, bounceB,
  accR, accG, accB,
  rayOffsets, w, h, stride, pad, nRays, nSteps, blend, bounceGain,
) {
  const gain = f(bounceGain);
  const useBounce = gain !== 0;
  const mix = f(blend);
  const keep = f(1 - mix);
  const fresh = mix >= 1;
  const invRays = f(1 / (nRays > 0 ? nRays : 1));
  const wide = w - (w % 4);

  for (let y = 0; y < h; y++) {
    const row = (y + pad) * stride + pad;
    for (let x = 0; x < wide; x++) {
      const base = row + x;
      let radR = 0;
      let radG = 0;
      let radB = 0;
      for (let r = 0, first = 0; r < nRays; r++, first += nSteps) {
        const end = first + nSteps;
        let through = 1;
        // Two copies of the march, so the bounce test stays out of the step loop.
        if (useBounce) {
          for (let k = first; k < end; k++) {
            const at = base + rayOffsets[k];
            radR += through * (emitR[at] + bounceR[at] * gain);
            radG += through * (emitG[at] + bounceG[at] * gain);
            radB += through * (emitB[at] + bounceB[at] * gain);
            through = f(through * transCell[at]);
            if (!(through > CUTOFF)) break;
          }
        } else {
          for (let k = first; k < end; k++) {
            const at = base + rayOffsets[k];
            radR += through * emitR[at];
            radG += through * emitG[at];
            radB += through * emitB[at];
            through = f(through * transCell[at]);
            if (!(through > CUTOFF)) break;
          }
        }
      }
      const i = y * w + x;
      if (fresh) {
        accR[i] = radR * invRays;
        accG[i] = radG * invRays;
        accB[i] = radB * invRays;
      } else {
        accR[i] = accR[i] * keep + radR * invRays * mix;
        accG[i] = accG[i] * keep + radG * invRays * mix;
        accB[i] = accB[i] * keep + radB * invRays * mix;
      }
    }
  }

  // Light arriving on opaque surfaces becomes next frame's one-bounce emission.
  for (let y = 0; y < h; y++) {
    const row = (y + pad) * stride + pad;
    for (let x = 0; x < wide; x++) {
      const cell = row + x;
      const t = transCell[cell];
      if (t < 0.5) {
        const i = y * w + x;
        const albedo = (1 - t) * ALBEDO;
        bounceR[cell] = accR[i] * albedo;
        bounceG[cell] = accG[i] * albedo;
        bounceB[cell] = accB[i] * albedo;
      } else {
        bounceR[cell] = 0;
        bounceG[cell] = 0;
        bounceB[cell] = 0;
      }
    }
  }
  return w * h;
}

const GLASS_BELOW = f(0.9);
const EDGE_LIGHT = f(0.6);
const CORE = f(0.08);
const OBSIDIAN_RG = f(16 / 255);
const OBSIDIAN_B = f(22 / 255);
const SHEEN_R = f(0.03);
const SHEEN_G = f(0.05);
const SHEEN_B = f(0.08);

// Algebraic Reinhard and quadratic gamma over a display floor, rounded to a byte.
function shade(v, exposure, floor) {
  const m = f(v * exposure);
  const c = f(m / f(1 + m));
  const lit = f(floor + f(f(c * f(2 - c)) * f(1 - floor)));
  const scaled = f(f(lit * 255) + 0.5);
  return scaled >= 255 ? 255 : scaled > 0 ? scaled | 0 : 0;
}

export function tonemapRgbaJs(
  accR, accG, accB,
  emitR, emitG, emitB, transCell,
  fbRgba, w, h, stride, pad, exposure,
) {
  const ex = f(exposure);
  let hash = 2166136261 | 0;
  for (let y = 0; y < h; y++) {
    const row = (y + pad) * stride + pad;
    for (let x = 0; x < w; x++) {
      const cell = row + x;
      const i = y * w + x;
      const t = transCell[cell];
      const er = emitR[cell];
      const eg = emitG[cell];
      const eb = emitB[cell];
      let vr = accR[i];
      let vg = accG[i];
      let vb = accB[i];
      let floorR = 0;
      let floorG = 0;
      let floorB = 0;
      if (t === 0 && er === 0 && eg === 0 && eb === 0) {
        vr = f(vr * EDGE_LIGHT);
        vg = f(vg * EDGE_LIGHT);
        vb = f(vb * EDGE_LIGHT);
        floorR = OBSIDIAN_RG;
        floorG = OBSIDIAN_RG;
        floorB = OBSIDIAN_B;
      } else {
        const core = f(f(f(er + eg) + eb) * CORE);
        vr = f(f(vr + er) + core);
        vg = f(f(vg + eg) + core);
        vb = f(f(vb + eb) + core);
        if (t > 0 && t < GLASS_BELOW) {
          floorR = SHEEN_R;
          floorG = SHEEN_G;
          floorB = SHEEN_B;
        }
      }
      const r = shade(vr, ex, floorR);
      const g = shade(vg, ex, floorG);
      const b = shade(vb, ex, floorB);
      const at = i * 4;
      fbRgba[at] = r;
      fbRgba[at + 1] = g;
      fbRgba[at + 2] = b;
      fbRgba[at + 3] = 255;
      hash = Math.imul(hash ^ r, 16777619);
      hash = Math.imul(hash ^ g, 16777619);
      hash = Math.imul(hash ^ b, 16777619);
      hash = Math.imul(hash ^ 255, 16777619);
    }
  }
  return hash >>> 0;
}

/** mode: 0 neon light, 1 obsidian wall, 2 tinted glass, 3 eraser. Returns cells changed. */
export function paintBrushJs(
  emitR, emitG, emitB, transCell,
  stride, pad, w, h, cx, cy, radius, r, g, b, trans, mode,
) {
  let newR = 0;
  let newG = 0;
  let newB = 0;
  let newT = AIR_TRANS;
  if (mode === 0) {
    newR = r;
    newG = g;
    newB = b;
  } else if (mode === 1) {
    newT = WALL_TRANS;
  } else if (mode === 2) {
    const tint = f(0.18);
    newR = f(r) * tint;
    newG = f(g) * tint;
    newB = f(b) * tint;
    newT = trans;
  } else if (mode !== 3) {
    return 0;
  }
  const x0 = f(cx);
  const y0 = f(cy);
  const reach = f(f(radius) * f(radius));
  let changed = 0;
  for (let y = 0; y < h; y++) {
    const dy = f(y - y0);
    const row = (y + pad) * stride + pad;
    for (let x = 0; x < w; x++) {
      const dx = f(x - x0);
      if (f(f(dx * dx) + f(dy * dy)) <= reach) {
        const cell = row + x;
        emitR[cell] = newR;
        emitG[cell] = newG;
        emitB[cell] = newB;
        transCell[cell] = newT;
        changed++;
      }
    }
  }
  return changed;
}

// ---- scene presets ---------------------------------------------------------------------

const light = (r, g, b) => ({ r, g, b, t: AIR_TRANS });
const tinted = (r, g, b) => ({ r, g, b, t: GLASS_TRANS });
const WALL = { r: 0, g: 0, b: 0, t: WALL_TRANS };

const CRIMSON = light(5.5, 0.22, 0.5);
const CYAN = light(0.12, 3.4, 4.6);
const AMBER = light(5.0, 2.4, 0.2);
const BONE = light(3.4, 3.1, 2.8);
const VIOLET = light(2.2, 0.5, 5.0);

const RUBY_GLASS = tinted(0.2, 0.02, 0.05);
const AMBER_GLASS = tinted(0.18, 0.09, 0.01);
const JADE_GLASS = tinted(0.02, 0.15, 0.08);
const AZURE_GLASS = tinted(0.02, 0.09, 0.2);
const VIOLET_GLASS = tinted(0.11, 0.03, 0.2);

export const PRESETS = ['atrium', 'double-slit', 'prism', 'labyrinth', 'clear'];

export const PRESET_META = [
  { id: 'atrium', label: 'Neon Atrium', description: 'Obsidian columns, crimson, cyan, amber and violet neon, glass prism slats.' },
  { id: 'double-slit', label: 'Double Slit', description: 'Crimson and cyan lamps beaming through a two-slit wall.' },
  { id: 'prism', label: 'Prism Corridor', description: 'A white lamp seen through angled panes of coloured glass.' },
  { id: 'labyrinth', label: 'Blood Labyrinth', description: 'A multi-room shadow maze lit by glowing nodes.' },
  { id: 'clear', label: 'Clear', description: 'A dark, empty room ready to paint.' },
];

// Drawing helpers over interior coordinates. Rectangles are half open: [x0, x1) x [y0, y1).
function painter(emitR, emitG, emitB, transCell) {
  const put = (x, y, m) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const cell = (y + PAD) * STRIDE + x + PAD;
    emitR[cell] = m.r;
    emitG[cell] = m.g;
    emitB[cell] = m.b;
    transCell[cell] = m.t;
  };
  const rect = (x0, y0, x1, y1, m) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) put(x, y, m);
  };
  const disc = (cx, cy, radius, m) => {
    for (let y = cy - radius; y <= cy + radius; y++) {
      for (let x = cx - radius; x <= cx + radius; x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius * radius) put(x, y, m);
      }
    }
  };
  const line = (x0, y0, x1, y1, thick, m) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let i = 0; i <= steps; i++) {
      const x = Math.round(x0 + ((x1 - x0) * i) / steps);
      const y = Math.round(y0 + ((y1 - y0) * i) / steps);
      rect(x, y, x + thick, y + thick, m);
    }
  };
  return { rect, disc, line };
}

const SCENES = {
  atrium({ rect, disc, line }) {
    // Side bars in shallow alcoves.
    rect(7, 26, 10, 82, CRIMSON);
    rect(182, 26, 185, 82, CYAN);
    rect(0, 18, 16, 22, WALL);
    rect(0, 86, 16, 90, WALL);
    rect(176, 18, 192, 22, WALL);
    rect(176, 86, 192, 90, WALL);
    // Amber clerestory strip.
    rect(78, 5, 114, 8, AMBER);
    rect(72, 12, 90, 15, WALL);
    rect(102, 12, 120, 15, WALL);
    // Colonnade.
    for (const x of [36, 62, 122, 148]) {
      rect(x, 24, x + 8, 36, WALL);
      rect(x, 72, x + 8, 84, WALL);
    }
    // Prism slats around a central plinth.
    line(72, 66, 86, 42, 2, RUBY_GLASS);
    line(84, 68, 98, 44, 2, VIOLET_GLASS);
    line(96, 66, 110, 42, 2, AZURE_GLASS);
    line(108, 68, 122, 44, 2, JADE_GLASS);
    disc(96, 93, 6, WALL);
    disc(46, 54, 4, WALL);
    disc(146, 54, 4, WALL);
    rect(62, 101, 80, 103, VIOLET);
    rect(112, 101, 130, 103, VIOLET);
  },

  'double-slit'({ rect, disc }) {
    // The barrier, with two slits. Rays reach 36 to 40 cells, so the lamps sit close to it.
    rect(92, 0, 96, 40, WALL);
    rect(92, 46, 96, 62, WALL);
    rect(92, 68, 96, H, WALL);
    disc(78, 43, 4, light(11, 0.4, 0.9));
    disc(78, 65, 4, light(0.25, 6.8, 9));
    // A baffle behind the lamps and a screen that catches the beams.
    rect(52, 22, 56, 86, WALL);
    rect(118, 8, 122, 100, WALL);
    // Dim framing lamps.
    const dim = light(0.4, 0.09, 0.9);
    rect(20, 34, 22, 74, dim);
    rect(160, 34, 162, 74, dim);
  },

  prism({ rect, line }) {
    // Corridor walls.
    rect(0, 14, W, 18, WALL);
    rect(0, 90, W, 94, WALL);
    // Lamp house with a single aperture.
    rect(8, 36, 13, 72, BONE);
    rect(20, 18, 24, 46, WALL);
    rect(20, 62, 24, 90, WALL);
    line(52, 74, 68, 32, 3, RUBY_GLASS);
    line(76, 76, 92, 34, 3, AMBER_GLASS);
    line(100, 74, 116, 32, 3, JADE_GLASS);
    line(124, 76, 140, 34, 3, AZURE_GLASS);
    line(148, 74, 164, 32, 3, VIOLET_GLASS);
    rect(60, 19, 76, 21, CRIMSON);
    rect(108, 87, 124, 89, CYAN);
    rect(184, 30, 187, 78, AMBER);
  },

  labyrinth({ rect, disc }) {
    // Outer wall.
    rect(0, 0, W, 3, WALL);
    rect(0, H - 3, W, H, WALL);
    rect(0, 0, 3, H, WALL);
    rect(W - 3, 0, W, H, WALL);
    // Rooms and doorways.
    rect(44, 3, 48, 40, WALL);
    rect(44, 56, 48, 105, WALL);
    rect(92, 20, 96, 88, WALL);
    rect(144, 3, 148, 52, WALL);
    rect(144, 68, 148, 105, WALL);
    rect(3, 68, 28, 72, WALL);
    rect(48, 34, 76, 38, WALL);
    rect(64, 70, 92, 74, WALL);
    rect(96, 52, 126, 56, WALL);
    rect(116, 20, 144, 24, WALL);
    rect(112, 80, 116, 105, WALL);
    rect(164, 34, 189, 38, WALL);
    disc(18, 20, 3, CRIMSON);
    disc(68, 92, 3, AMBER);
    disc(70, 16, 2, VIOLET);
    disc(120, 38, 3, CYAN);
    disc(172, 86, 3, CRIMSON);
    disc(170, 16, 2, BONE);
    disc(20, 90, 2, CYAN);
  },

  clear() {},
};

/** Clears all planes (the padding stays opaque and dark), then draws one preset. */
export function populatePreset(presetId, emitR, emitG, emitB, transCell) {
  if (!Object.hasOwn(SCENES, presetId)) throw new Error(`unknown preset: ${presetId}`);
  emitR.fill(0);
  emitG.fill(0);
  emitB.fill(0);
  transCell.fill(0);
  for (let y = 0; y < H; y++) {
    const row = (y + PAD) * STRIDE + PAD;
    transCell.fill(AIR_TRANS, row, row + W);
  }
  SCENES[presetId](painter(emitR, emitG, emitB, transCell));
}
