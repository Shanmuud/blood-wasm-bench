// UI verification for BLOODGLOW. Zero dependencies: `node tests/verify_ui.mjs`.
//
// Runs with or without the engine (web/js/gi-engine-js.js, web/wasm/*): the worker
// protocol is tested against a tiny stand-in engine, and the integration tests at the
// bottom run only when the real engine files are present.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...p) => path.join(root, ...p);
const read = (...p) => readFileSync(at(...p), 'utf8');
const load = (...p) => import(pathToFileURL(at(...p)).href);

const JS_FILES = ['web/js/worker-blood.js', 'web/js/worker-js.js', 'web/js/app.js'];

// ---------------------------------------------------------------- static checks

test('workers and app pass node --check', () => {
  for (const f of JS_FILES) execFileSync(process.execPath, ['--check', at(f)], { stdio: 'pipe' });
});

test('deliverable files exist', () => {
  for (const f of ['web/index.html', 'web/styles.css', '.github/workflows/pages.yml', 'LICENSE', 'README.md']) {
    assert.ok(existsSync(at(f)), `missing ${f}`);
  }
});

test('page loads nothing from another origin', () => {
  const remote = /^(https?:)?\/\//i;
  const html = read('web/index.html');
  for (const [, tag, attrs] of html.matchAll(/<(script|link|img|iframe|source|video|audio)\b([^>]*)>/gi)) {
    for (const [, url] of attrs.matchAll(/\b(?:src|href)\s*=\s*"([^"]*)"/gi)) {
      assert.ok(!remote.test(url), `<${tag}> loads ${url}`);
    }
  }
  const css = read('web/styles.css');
  assert.ok(!/@import/.test(css), 'no @import');
  for (const [, url] of css.matchAll(/url\(\s*['"]?([^'")]+)/g)) assert.ok(!remote.test(url), `css loads ${url}`);
  for (const f of readdirSync(at('web/js'))) {
    const src = read('web/js', f);
    for (const [, spec] of src.matchAll(/(?:from\s+|import\s*\(\s*|fetch\s*\(\s*|new URL\(\s*)['"]([^'"]+)['"]/g)) {
      assert.ok(!remote.test(spec), `${f} loads ${spec}`);
    }
  }
});

test('site uses only relative URLs (it is served from /blood-wasm-bench/)', () => {
  const html = read('web/index.html');
  for (const [, url] of html.matchAll(/\b(?:src|href)="([^"]*)"/g)) {
    assert.ok(!(url.startsWith('/') && !url.startsWith('//')), `root-absolute URL ${url}`);
  }
});

test('no innerHTML in web/js', () => {
  for (const f of readdirSync(at('web/js'))) {
    assert.ok(!/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(read('web/js', f)), f);
  }
});

test('every DOM id referenced by app.js exists in index.html', () => {
  const app = read('web/js/app.js');
  const html = read('web/index.html');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const refs = [...app.matchAll(/(?:\$|getElementById)\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  assert.ok(refs.length > 10, 'expected app.js to look up its controls by id');
  for (const id of refs) assert.ok(ids.has(id), `app.js wants #${id}`);
});

test('every control has an accessible name', () => {
  const html = read('web/index.html');
  const labelled = new Set([...html.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map((m) => m[1]));
  const named = (attrs, body = '') => {
    if (/\baria-label(ledby)?="[^"]+"/.test(attrs)) return true;
    const id = attrs.match(/\bid="([^"]+)"/)?.[1];
    if (id && labelled.has(id)) return true;
    return body.replace(/<[^>]+>/g, '').trim().length > 0;
  };
  let seen = 0;
  for (const [all, , attrs, body] of html.matchAll(/<(button|a|select|textarea)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    seen++;
    assert.ok(named(attrs, body), `unnamed control: ${all}`);
  }
  for (const [all, , attrs] of html.matchAll(/<(input|canvas)\b([^>]*)>/g)) {
    seen++;
    assert.ok(named(attrs), `unnamed control: ${all}`);
  }
  assert.ok(seen > 20);
});

test('html offers every control the spec names', () => {
  const html = read('web/index.html');
  const values = (attr) => [...html.matchAll(new RegExp(`data-${attr}="([^"]+)"`, 'g'))].map((m) => m[1]);
  assert.deepEqual(values('rays'), ['12', '16', '24', '32', '48']);
  assert.deepEqual(values('preset'), ['atrium', 'double-slit', 'prism', 'labyrinth', 'clear']);
  assert.deepEqual(values('tool'), ['neon', 'wall', 'glass', 'eraser']);
  assert.deepEqual(values('color'), ['crimson', 'cyan', 'amber', 'bone']);
  assert.deepEqual(values('size'), ['s', 'm', 'l']);
  assert.deepEqual(values('view'), ['split', 'blood', 'js']);
});

const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const luminance = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('colour tokens meet WCAG AA, including panels over a pure white scene', () => {
  const css = read('web/styles.css');
  const tokens = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
  const alpha = Number(css.match(/--panel-alpha:\s*([\d.]+)/)?.[1]);
  assert.ok(alpha > 0.8 && alpha <= 1);
  const worstPanel = hexRgb(tokens.panel).map((v) => v * alpha + 255 * (1 - alpha));
  for (const fg of ['text', 'muted', 'blood-text', 'amber', 'ok']) {
    for (const [name, bg] of [['ink', hexRgb(tokens.ink)], ['chip', hexRgb(tokens.chip)], ['panel over white', worstPanel]]) {
      const c = contrast(hexRgb(tokens[fg]), bg);
      assert.ok(c >= 4.5, `--${fg} on ${name}: ${c.toFixed(2)}`);
    }
  }
  for (const bg of ['blood', 'amber', 'text']) {
    const c = contrast(hexRgb(tokens.ink), hexRgb(tokens[bg]));
    assert.ok(c >= 4.5, `--ink on --${bg}: ${c.toFixed(2)}`);
  }
});

test('pages workflow deploys web/ from main', () => {
  const yml = read('.github/workflows/pages.yml');
  for (const needle of ['branches: [main]', 'pages: write', 'id-token: write', 'actions/upload-pages-artifact@v3', 'actions/deploy-pages@v4', 'path: web']) {
    assert.ok(yml.includes(needle), `pages.yml lacks ${needle}`);
  }
});

const kernel = at('bloodglow/src/main.blood');
test('the drawer quotes the Blood kernel verbatim', { skip: !existsSync(kernel) && 'engine not merged yet' }, () => {
  const lines = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  const excerpt = read('web/index.html').match(/aria-label="Blood inner loop"><code>([\s\S]*?)<\/code>/)[1]
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  assert.ok(lines(read('bloodglow/src/main.blood')).includes(lines(excerpt)),
    'main.blood changed: copy the new inner loop into the "Blood inner loop" block of web/index.html');
});

test('licence and readme carry the required facts', () => {
  assert.match(read('LICENSE'), /MIT License[\s\S]*Copyright \(c\) 2026 Rishi Kanth/);
  const readme = read('README.md');
  for (const needle of ['BLOODGLOW', 'https://shanmuud.github.io/blood-wasm-bench/', 'npx serve web', 'script/build_wasm']) {
    assert.ok(readme.includes(needle), `README lacks ${needle}`);
  }
});

// ---------------------------------------------------------------- app helpers

test('importing app.js and the workers has no side effects', async () => {
  for (const f of JS_FILES) await load(f);
});

test('split divider is clamped and view modes override it', async () => {
  const { clampSplit, splitForView } = await load('web/js/app.js');
  assert.equal(clampSplit(-3), 0);
  assert.equal(clampSplit(7), 1);
  assert.equal(clampSplit(0.55), 0.55);
  assert.equal(clampSplit(Number.NaN), 0.55);
  assert.equal(splitForView('split', 0.3), 0.3);
  assert.equal(splitForView('blood', 0.3), 1);
  assert.equal(splitForView('js', 0.3), 0);
});

test('the scene covers a near-16:9 viewport and is contained on a portrait phone', async () => {
  const { fitRect } = await load('web/js/app.js');
  assert.deepEqual(fitRect(1920, 1080, 192, 108), { x: 0, y: 0, w: 1920, h: 1080 });
  const wide = fitRect(1920, 950, 192, 108);
  assert.ok(wide.w >= 1920 && wide.h >= 950, 'covers');
  const phone = fitRect(390, 844, 192, 108);
  assert.ok(phone.w <= 390 && phone.h <= 844, 'contains');
  assert.ok(Math.abs(phone.w / phone.h - 16 / 9) < 0.01);
});

test('pointer positions map to grid cells', async () => {
  const { pointerToCell } = await load('web/js/app.js');
  const rect = { x: 100, y: 50, w: 384, h: 216 };
  assert.deepEqual(pointerToCell(100, 50, rect, 192, 108), { x: -0.5, y: -0.5 });
  assert.deepEqual(pointerToCell(100 + 384, 50 + 216, rect, 192, 108), { x: 191.5, y: 107.5 });
});

test('a fast drag is interpolated into a gap-free stroke', async () => {
  const { interpolateStroke } = await load('web/js/app.js');
  const stamps = interpolateStroke({ x: 0, y: 0 }, { x: 60, y: 30 }, 2);
  let prev = { x: 0, y: 0 };
  for (const p of stamps) {
    assert.ok(Math.hypot(p.x - prev.x, p.y - prev.y) <= 2 + 1e-9);
    prev = p;
  }
  assert.deepEqual(stamps.at(-1), { x: 60, y: 30 });
  assert.deepEqual(interpolateStroke({ x: 5, y: 5 }, { x: 5, y: 5 }, 2), [{ x: 5, y: 5 }]);
});

test('right-drag paints a wall with the neon tool and otherwise the chosen tool', async () => {
  const { brushFor } = await load('web/js/app.js');
  assert.equal(brushFor('neon', 'cyan', 'm', 0).mode, 0);
  assert.equal(brushFor('neon', 'cyan', 'm', 2).mode, 1);
  assert.equal(brushFor('glass', 'cyan', 'm', 2).mode, 2);
  assert.equal(brushFor('eraser', 'cyan', 'm', 0).mode, 3);
  assert.ok(brushFor('neon', 'cyan', 's', 0).radius < brushFor('neon', 'cyan', 'l', 0).radius);
  const [r, g, b] = brushFor('neon', 'crimson', 'm', 0).color;
  assert.ok(r > g && r > b);
});

test('HUD text reports measured values and never invents missing ones', async () => {
  const { formatKB, formatBloodHud, formatJsHud, speedLabel } = await load('web/js/app.js');
  assert.equal(formatKB(6144), '6.0 KB');
  const blood = formatBloodHud({ variant: 'simd', raw: 6144, gzip: 3072, imports: 0, allocs: 0, fps: 61.2, ms: 9.84 });
  assert.equal(blood, 'SIMD128 · 6.0 KB (3.0 KB gz) · 0 imports · 0 allocs/f · 61 FPS · 9.8 ms');
  const unknown = formatBloodHud({ variant: 'scalar' });
  assert.match(unknown, /^Scalar · /);
  assert.ok(!/\b0 (imports|allocs)/.test(unknown), unknown);
  assert.equal(speedLabel(10, 35), '3.5× slower');
  assert.equal(speedLabel(40, 20), '2.0× faster');
  assert.equal(speedLabel(10, undefined), '');
  assert.equal(formatJsHud({ fps: 12.4, ms: 80.02, bloodMs: 20 }), '12 FPS · 80.0 ms · 4.0× slower');
});

test('frame statistics average a sliding window', async () => {
  const { createFrameStats } = await load('web/js/app.js');
  const s = createFrameStats(4);
  assert.equal(s.ms(), undefined);
  for (const ms of [100, 100, 10, 10, 10, 10]) s.push(ms, ms * 2);
  assert.equal(s.ms(), 10);
  assert.equal(s.fps(), 50);
});

test('parity verdict compares pixels, not just hashes', async () => {
  const { compareProbe } = await load('web/js/app.js');
  const px = (...v) => new Uint8Array(v);
  assert.equal(compareProbe({ hash: 1, pixels: px(1, 2) }, { hash: 1, pixels: px(1, 2) }).state, 'exact');
  assert.equal(compareProbe({ hash: 1, pixels: px(1, 2) }, { hash: 9, pixels: px(2, 2) }).state, 'close');
  const bad = compareProbe({ hash: 1, pixels: px(1, 2) }, { hash: 9, pixels: px(90, 2) });
  assert.equal(bad.state, 'differs');
  assert.equal(bad.maxDelta, 89);
});

test('a missing WASM binary forces the JS view and disables Blood controls', async () => {
  const { availability } = await load('web/js/app.js');
  assert.deepEqual(availability({ simd: false, scalar: false }), { blood: false, toggle: false, forcedView: 'js' });
  assert.deepEqual(availability({ simd: true, scalar: false }), { blood: true, toggle: false, forcedView: null });
  assert.deepEqual(availability({ simd: true, scalar: true }), { blood: true, toggle: true, forcedView: null });
});

test('copied summary only states what was measured', async () => {
  const { buildSummary } = await load('web/js/app.js');
  const text = buildSummary({
    url: 'https://example.test/', rays: 24, steps: 36, width: 192, height: 108,
    blood: { variant: 'simd', raw: 6144, gzip: 3072, imports: 0, allocs: 0, fps: 60, ms: 10 },
    js: { fps: 20, ms: 35 }, cores: 8,
  });
  assert.match(text, /192×108 · 24 rays × 36 steps/);
  assert.match(text, /Blood WASM .*10\.0 ms/);
  assert.match(text, /Fair JS .*35\.0 ms · 3\.5× slower/);
  const degraded = buildSummary({ url: 'u', rays: 24, steps: 36, width: 192, height: 108, blood: null, js: { fps: 20, ms: 35 } });
  assert.match(degraded, /Blood WASM: not loaded/);
  assert.ok(!/slower|faster/.test(degraded));
});

// ---------------------------------------------------------------- worker protocol

// A stand-in with the frozen gi-engine-js contract on a tiny grid. Its "rendering" just
// records what it was given, so the tests can observe the scene the workers build.
function fakeEngine() {
  const W = 16, H = 8, PAD = 2, STRIDE = W + PAD * 2, TH = H + PAD * 2, GRID_N = STRIDE * TH;
  const calls = [];
  const cell = (x, y) => (y + PAD) * STRIDE + x + PAD;
  return {
    W, H, PAD, STRIDE, TH, GRID_N, MAX_RAYS: 48, MAX_STEPS: 40, calls, cell,
    buildRayOffsets(nRays, nSteps, stride, phase, out) {
      for (let i = 0; i < nRays * nSteps; i++) out[i] = phase + 1;
      return out;
    },
    populatePreset(id, r, g, b, t) {
      r.fill(0); g.fill(0); b.fill(0); t.fill(0);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) t[cell(x, y)] = 0.955;
      r[cell(0, 0)] = id === 'clear' ? 0 : 1;
    },
    paintBrushJs(r, g, b, t, stride, pad, w, h, cx, cy, radius, cr, cg, cb, trans, mode) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if ((x - cx) ** 2 + (y - cy) ** 2 > radius * radius) continue;
          const i = (y + pad) * stride + x + pad;
          r[i] = mode === 0 ? cr : 0; g[i] = mode === 0 ? cg : 0; b[i] = mode === 0 ? cb : 0;
          t[i] = mode === 1 ? 0 : 0.955;
        }
      }
    },
    renderGiFrameJs(er, eg, eb, t, br, bg, bb, ar, ag, ab, rays, w, h, stride, pad, nRays, nSteps, blend, gain) {
      calls.push({ nRays, nSteps, blend, gain, phase: rays[0] - 1, rayLen: rays.length, emit: er.slice(), accBefore: ar[0] });
      ar.fill(0.5);
      br.fill(0.25);
      return w * h;
    },
    tonemapRgbaJs(ar, ag, ab, er, eg, eb, t, fb) {
      let h = 0;
      for (let i = 0; i < er.length; i++) h = (h * 31 + er[i] * 7 + t[i] * 1000) >>> 0;
      fb.fill(h & 255);
      return h >>> 0;
    },
  };
}

async function makeCore(settings = {}) {
  const worker = await load('web/js/worker-js.js');
  const gi = fakeEngine();
  const posted = [];
  let clock = 1000;
  const core = worker.createEngineCore({
    gi,
    backends: { js: worker.createJsBackend(gi) },
    active: 'js',
    post: (msg) => posted.push(msg),
    wallClock: () => clock,
    perfClock: () => clock,
  });
  core.handle({ type: 'init', epoch: 0, preset: 'atrium', settings });
  return { core, gi, posted, tick: (ms) => { clock += ms; }, last: (type) => posted.filter((m) => m.type === type).at(-1) };
}

test('the orbiting orb leaves no trail and never enters the base scene', async () => {
  const { core, gi, tick } = await makeCore({ orb: true });
  core.step();
  const first = gi.calls.at(-1).emit;
  tick(1500);
  core.step();
  const second = gi.calls.at(-1).emit;
  const lit = (p) => p.reduce((n, v) => n + (v > 0), 0);
  assert.ok(lit(first) > 1, 'orb stamped');
  assert.notDeepEqual(first, second, 'orb moved');
  core.handle({ type: 'settings', settings: { orb: false } });
  core.step();
  assert.equal(lit(gi.calls.at(-1).emit), 1, 'only the preset light remains');
});

test('strokes survive orb movement and presets replace them', async () => {
  const { core, gi, tick } = await makeCore({ orb: true });
  core.handle({ type: 'stroke', stamps: [{ x: 8, y: 4 }], radius: 0.5, mode: 0, color: [2, 0, 0], trans: 0.955 });
  for (let i = 0; i < 5; i++) { tick(700); core.step(); }
  core.handle({ type: 'settings', settings: { orb: false } });
  core.step();
  assert.equal(gi.calls.at(-1).emit[gi.cell(8, 4)], 2);
  core.handle({ type: 'preset', id: 'clear' });
  core.step();
  assert.equal(gi.calls.at(-1).emit[gi.cell(8, 4)], 0);
});

test('temporal smoothing rotates four ray phases; off means one fresh fixed phase', async () => {
  const { core, gi } = await makeCore({ temporal: true, rays: 12, steps: 8 });
  for (let i = 0; i < 5; i++) core.step();
  assert.deepEqual(gi.calls.map((c) => c.phase), [0, 1, 2, 3, 0]);
  assert.equal(gi.calls[0].blend, 1, 'first frame after a preset is fresh');
  assert.ok(gi.calls[1].blend < 1);
  assert.equal(gi.calls[0].rayLen, 96);
  core.handle({ type: 'settings', settings: { temporal: false, rays: 48 } });
  core.step();
  assert.equal(gi.calls.at(-1).blend, 1);
  assert.equal(gi.calls.at(-1).phase, 0);
  assert.equal(gi.calls.at(-1).rayLen, 384);
});

test('the bounce toggle sets the engine gain to zero', async () => {
  const { core, gi } = await makeCore();
  core.step();
  assert.ok(gi.calls.at(-1).gain > 0);
  core.handle({ type: 'settings', settings: { bounce: false } });
  core.step();
  assert.equal(gi.calls.at(-1).gain, 0);
});

test('frames are sent in recycled buffers and the engine never waits for them', async () => {
  const { core, gi, posted } = await makeCore();
  for (let i = 0; i < 6; i++) core.step();
  const frames = posted.filter((m) => m.type === 'frame');
  assert.equal(frames.length, 6);
  assert.equal(gi.calls.length, 6);
  const withPixels = frames.filter((m) => m.buffer);
  assert.equal(withPixels.length, 3, 'pool is bounded');
  assert.equal(withPixels[0].buffer.byteLength, 16 * 8 * 4);
  core.handle({ type: 'recycle', buffer: withPixels[0].buffer });
  core.step();
  assert.equal(posted.at(-1).buffer, withPixels[0].buffer);
});

test('a parity probe is deterministic and leaves the live accumulators alone', async () => {
  const { core, gi, last, tick } = await makeCore({ orb: true });
  core.step();
  core.handle({ type: 'probe', id: 1 });
  const one = last('parity');
  assert.equal(gi.calls.at(-2).accBefore, 0, 'probe starts from a clean scratch accumulator');
  assert.equal(gi.calls.at(-1).blend, 1);
  for (let i = 0; i < 3; i++) { tick(900); core.step(); }
  assert.equal(gi.calls.at(-1).accBefore, 0.5, 'live accumulator kept');
  core.handle({ type: 'probe', id: 2 });
  const two = last('parity');
  assert.equal(two.hash, one.hash);
  assert.deepEqual(new Uint8Array(two.buffer), new Uint8Array(one.buffer));
});

test('a probe does not count as a slow frame', async () => {
  const { core, posted, tick } = await makeCore();
  core.step();
  tick(16);
  core.step();
  assert.equal(posted.at(-1).interval, 16);
  core.handle({ type: 'probe', id: 1 });
  tick(900);
  core.step();
  assert.equal(posted.at(-1).interval, undefined);
});

test('the worker loop replays early messages, yields between frames and stops when paused', async () => {
  const { startWorker } = await load('web/js/worker-js.js');
  const log = [];
  let paused = true;
  let steps = 0;
  const core = {
    get paused() { return paused; },
    handle(msg) {
      if (msg.type === 'trap') return false;
      log.push(msg.type);
      paused = msg.type !== 'init';
      return true;
    },
    step() { steps++; },
  };
  const scope = { postMessage: (m) => log.push(m.type) };
  const other = [];
  const stop = startWorker(scope, async () => core, (m) => other.push(m.type));
  try {
    scope.onmessage({ data: { type: 'init' } });
    scope.onmessage({ data: { type: 'trap' } });
    const settle = () => new Promise((r) => setTimeout(r, 30));
    await settle();
    assert.deepEqual(log, ['init']);
    assert.deepEqual(other, ['trap']);
    assert.ok(steps > 1, 'loop runs');
    scope.onmessage({ data: { type: 'pause' } });
    await settle();
    const stopped = steps;
    await settle();
    assert.equal(steps, stopped, 'loop stopped');
    core.step = () => { throw new Error('kaboom'); };
    scope.onmessage({ data: { type: 'init' } });
    await settle();
    assert.equal(log.at(-1), 'fatal');
  } finally {
    stop();
  }
});

// ---------------------------------------------------------------- WASM backend

function mockExports(gi) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  let brk = 64;
  const log = [];
  let allocs = 0n;
  return {
    log,
    memory,
    blood_alloc(bytes, align) {
      brk = Math.ceil(brk / align) * align;
      const ptr = brk;
      brk += bytes;
      // Grow on demand so earlier views detach, as they would in a real instance.
      while (brk > memory.buffer.byteLength) memory.grow(1);
      return ptr;
    },
    blood_free() {},
    render_gi_frame: (...a) => { log.push(['render', a]); return gi.W * gi.H; },
    tonemap_rgba: (...a) => { log.push(['tonemap', a]); return -1; },
    paint_brush: (...a) => { log.push(['paint', a]); return 0; },
    probe_heap_allocs: () => allocs,
    trigger_overflow_trap: () => 0,
    bump: () => { allocs += 3n; },
  };
}

test('WASM calls follow the frozen (ptr, element count) ABI', async () => {
  const { createWasmBackend } = await load('web/js/worker-blood.js');
  const gi = fakeEngine();
  const e = mockExports(gi);
  const be = createWasmBackend('simd', e, gi);
  const v = be.views;
  assert.ok(v.emitR.length === gi.GRID_N && v.emitR.buffer === e.memory.buffer, 'views are attached');
  const rays = v.rays[0].subarray(0, 24);
  be.render(be.live, be.main, rays, 4, 6, 0.25, 1);
  const [, r] = e.log.at(-1);
  const n = gi.GRID_N, px = gi.W * gi.H;
  assert.equal(r.length, 30);
  assert.deepEqual([1, 3, 5, 7, 9, 11, 13].map((i) => r[i]), Array(7).fill(n));
  assert.deepEqual([15, 17, 19].map((i) => r[i]), [px, px, px]);
  assert.deepEqual(r.slice(20), [v.rays[0].byteOffset, 24, gi.W, gi.H, gi.STRIDE, gi.PAD, 4, 6, 0.25, 1]);
  assert.deepEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18].map((i) => r[i]),
    [v.emitR, v.emitG, v.emitB, v.trans, v.bounceR, v.bounceG, v.bounceB, v.accR, v.accG, v.accB].map((a) => a.byteOffset));

  assert.equal(be.tonemap(be.live, be.main, 1.5), 0xffffffff, 'hash is unsigned');
  const [, t] = e.log.at(-1);
  assert.equal(t.length, 21);
  assert.deepEqual([0, 2, 4, 6, 8, 10, 12, 14].map((i) => t[i]),
    [v.accR, v.accG, v.accB, v.emitR, v.emitG, v.emitB, v.trans, v.fb].map((a) => a.byteOffset));
  assert.equal(t[15], px * 4);
  assert.deepEqual(t.slice(16), [gi.W, gi.H, gi.STRIDE, gi.PAD, 1.5]);

  be.paint(be.base, 3, 4, 2, 1, 0.5, 0.25, 0.78, 2);
  const [, p] = e.log.at(-1);
  assert.equal(p.length, 20);
  assert.equal(p[0], v.baseR.byteOffset);
  assert.deepEqual(p.slice(8), [gi.STRIDE, gi.PAD, gi.W, gi.H, 3, 4, 2, 1, 0.5, 0.25, 0.78, 2]);
});

test('switching SIMD off and on keeps the painted scene', async () => {
  const worker = await load('web/js/worker-js.js');
  const { createWasmBackend } = await load('web/js/worker-blood.js');
  const gi = fakeEngine();
  const simd = createWasmBackend('simd', mockExports(gi), gi);
  const scalar = createWasmBackend('scalar', mockExports(gi), gi);
  const posted = [];
  const core = worker.createEngineCore({
    gi, backends: { simd, scalar }, active: 'simd', post: (m) => posted.push(m), wallClock: () => 0, perfClock: () => 0,
  });
  core.handle({ type: 'init', epoch: 0, preset: 'atrium', settings: {} });
  simd.views.baseR[5] = 7;
  simd.views.accG[3] = 0.5;
  core.handle({ type: 'simd', on: false });
  core.step();
  assert.equal(scalar.views.baseR[5], 7);
  assert.equal(scalar.views.accG[3], 0.5);
  assert.equal(posted.at(-1).engine, 'scalar');
});

test('heap allocations per frame come from the runtime counter', async () => {
  const worker = await load('web/js/worker-js.js');
  const { createWasmBackend } = await load('web/js/worker-blood.js');
  const gi = fakeEngine();
  const e = mockExports(gi);
  const render = e.render_gi_frame;
  e.render_gi_frame = (...a) => { e.bump(); return render(...a); };
  const posted = [];
  const core = worker.createEngineCore({
    gi, backends: { simd: createWasmBackend('simd', e, gi) }, active: 'simd',
    post: (m) => posted.push(m), wallClock: () => 0, perfClock: () => 0,
  });
  core.handle({ type: 'init', epoch: 0, preset: 'atrium', settings: {} });
  core.step();
  assert.equal(posted.at(-1).allocs, 3);
});

const trapModule = (body) => new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 7, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f,
  3, 2, 1, 0,
  7, 25, 1, 21, ...Buffer.from('trigger_overflow_trap'), 0, 0,
  10, body.length + 2, 1, body.length, ...body,
]);

test('the trap lab catches a genuine WebAssembly RuntimeError on a fresh instance', async () => {
  const { runTrap } = await load('web/js/worker-blood.js');
  const trapping = new WebAssembly.Module(trapModule([0, 0x00, 0x0b]));
  for (let i = 0; i < 2; i++) {
    const result = runTrap(trapping);
    assert.equal(result.trapped, true);
    assert.match(result.message, /unreachable/);
  }
  const wrapping = new WebAssembly.Module(trapModule([0, 0x20, 0, 0x20, 1, 0x6a, 0x0b]));
  const result = runTrap(wrapping);
  assert.equal(result.trapped, false, 'a binary that wraps must not be reported as trapping');
  assert.match(result.message, /-2147483648/);
});

test('404, network failure and garbage bytes all degrade to "unavailable"', async () => {
  const { loadWasm } = await load('web/js/worker-blood.js');
  const notFound = await loadWasm('x.wasm', async () => ({ ok: false, status: 404 }));
  assert.equal(notFound.module, null);
  assert.match(notFound.error, /404/);
  const offline = await loadWasm('x.wasm', async () => { throw new TypeError('offline'); });
  assert.match(offline.error, /offline/);
  const garbage = await loadWasm('x.wasm', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
  assert.equal(garbage.module, null);
  const good = await loadWasm('x.wasm', async () => ({ ok: true, arrayBuffer: async () => trapModule([0, 0x00, 0x0b]).buffer }));
  assert.ok(good.module instanceof WebAssembly.Module);
  assert.ok(good.raw > 0 && good.gzip > 0 && good.imports === 0);
});

// ---------------------------------------------------------------- integration

const engineJs = at('web/js/gi-engine-js.js');
const wasm = ['simd', 'scalar'].map((v) => at(`web/wasm/bloodglow_${v}.wasm`));

test('integration: the Fair JS worker core renders every preset', { skip: !existsSync(engineJs) && 'engine not merged yet' }, async () => {
  const gi = await load('web/js/gi-engine-js.js');
  const worker = await load('web/js/worker-js.js');
  const posted = [];
  const core = worker.createEngineCore({
    gi, backends: { js: worker.createJsBackend(gi) }, active: 'js', post: (m) => posted.push(m),
    wallClock: () => 2000, perfClock: () => performance.now(),
  });
  core.handle({ type: 'init', epoch: 0, preset: 'atrium', settings: { rays: 12 } });
  for (const id of gi.PRESETS) {
    core.handle({ type: 'preset', id });
    core.step();
    const frame = posted.filter((m) => m.type === 'frame').at(-1);
    assert.ok(Number.isInteger(frame.hash));
    if (frame.buffer) core.handle({ type: 'recycle', buffer: frame.buffer });
  }
});

test('integration: Blood SIMD, Blood scalar and Fair JS agree through the worker cores',
  { skip: !(existsSync(engineJs) && wasm.every(existsSync)) && 'engine or wasm not merged yet' }, async () => {
    const gi = await load('web/js/gi-engine-js.js');
    const worker = await load('web/js/worker-js.js');
    const { loadWasm, createWasmBackend, instantiate, runTrap } = await load('web/js/worker-blood.js');
    const { compareProbe } = await load('web/js/app.js');
    const fsFetch = async (file) => ({ ok: true, arrayBuffer: async () => new Uint8Array(readFileSync(file)).buffer });
    const loaded = await Promise.all(wasm.map((f) => loadWasm(f, fsFetch)));
    const [simd, scalar] = loaded.map((l, i) => {
      assert.ok(l.module, l.error);
      assert.equal(l.imports, 0);
      return createWasmBackend(['simd', 'scalar'][i], instantiate(l.module), gi);
    });
    const posted = [];
    const run = (backends, active) => worker.createEngineCore({
      gi, backends, active, post: (m) => posted.push({ active, ...m }), wallClock: () => 2000, perfClock: () => performance.now(),
    });
    const blood = run({ simd, scalar }, 'simd');
    const js = run({ js: worker.createJsBackend(gi) }, 'js');
    for (const core of [blood, js]) core.handle({ type: 'init', epoch: 0, preset: 'atrium', settings: {} });
    const probe = (core) => { core.handle({ type: 'probe', id: 1 }); return posted.filter((m) => m.type === 'parity').at(-1); };
    for (const preset of gi.PRESETS) {
      for (const core of [blood, js]) core.handle({ type: 'preset', id: preset });
      const a = probe(blood);
      const b = probe(js);
      const verdict = compareProbe({ hash: a.hash, pixels: new Uint8Array(a.buffer) }, { hash: b.hash, pixels: new Uint8Array(b.buffer) });
      assert.notEqual(verdict.state, 'differs', `${preset}: max delta ${verdict.maxDelta}`);
    }
    blood.step();
    assert.equal(posted.filter((m) => m.type === 'frame').at(-1).allocs, 0);
    assert.equal(runTrap(loaded[0].module).trapped, true);
  });
