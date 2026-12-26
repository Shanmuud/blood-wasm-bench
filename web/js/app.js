// Main thread: composites the two workers' frames, handles input, and draws the HUD.

const DEFAULT_SPLIT = 0.55;
const MODES = { neon: 0, wall: 1, glass: 2, eraser: 3 };
const RADII = { s: 1.5, m: 3, l: 6 };
// Light emitted by each swatch, matching the lamps in gi-engine-js's presets.
const COLORS = {
  crimson: [5.5, 0.22, 0.5],
  cyan: [0.12, 3.4, 4.6],
  amber: [5, 2.4, 0.2],
  bone: [3.4, 3.1, 2.8],
};

// ---------------------------------------------------------------- pure helpers

export function clampSplit(value) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_SPLIT;
}

export function splitForView(view, split) {
  if (view === 'blood') return 1;
  if (view === 'js') return 0;
  return clampSplit(split);
}

/** Cover the viewport unless that would crop more than a quarter of the scene. */
export function fitRect(viewW, viewH, sceneW, sceneH) {
  const cover = Math.max(viewW / sceneW, viewH / sceneH);
  const contain = Math.min(viewW / sceneW, viewH / sceneH);
  const scale = contain / cover >= 0.75 ? cover : contain;
  const w = sceneW * scale;
  const h = sceneH * scale;
  return { x: (viewW - w) / 2, y: (viewH - h) / 2, w, h };
}

/** Pointer position to interior cell coordinates, where integers are cell centres. */
export function pointerToCell(px, py, rect, w, h) {
  return { x: ((px - rect.x) / rect.w) * w - 0.5, y: ((py - rect.y) / rect.h) * h - 0.5 };
}

/** Stamp positions from just after `from` up to and including `to`. */
export function interpolateStroke(from, to, spacing) {
  const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / spacing));
  return Array.from({ length: n }, (_, i) => {
    const t = (i + 1) / n;
    return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
  });
}

export function brushFor(tool, colorKey, size, button) {
  const resolved = button === 2 && tool === 'neon' ? 'wall' : tool;
  const intensity = { neon: 1, glass: 0.2 }[resolved] ?? 0;
  return {
    mode: MODES[resolved],
    radius: RADII[size],
    color: COLORS[colorKey].map((v) => v * intensity),
    trans: resolved === 'wall' ? 0 : resolved === 'glass' ? 0.78 : 0.955,
  };
}

export function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const fpsText = (fps) => `${fps === undefined ? '…' : Math.round(fps)} FPS`;
const msText = (ms) => `${ms === undefined ? '…' : ms.toFixed(1)} ms`;
const variantName = (variant) => (variant === 'scalar' ? 'Scalar' : 'SIMD128');

export function speedLabel(bloodMs, jsMs) {
  if (!bloodMs || !jsMs) return '';
  const ratio = jsMs / bloodMs;
  return ratio >= 1 ? `${ratio.toFixed(1)}× slower` : `${(1 / ratio).toFixed(1)}× faster`;
}

export function formatBloodHud({ variant, raw, gzip, imports, allocs, fps, ms }) {
  const size = raw === undefined ? null : `${formatKB(raw)}${gzip === undefined ? '' : ` (${formatKB(gzip)} gz)`}`;
  return [
    variantName(variant),
    size,
    imports === undefined ? null : `${imports} imports`,
    allocs === undefined ? null : `${allocs} allocs/f`,
    fpsText(fps),
    msText(ms),
  ].filter(Boolean).join(' · ');
}

export function formatJsHud({ fps, ms, bloodMs }) {
  return [fpsText(fps), msText(ms), speedLabel(bloodMs, ms)].filter(Boolean).join(' · ');
}

export function createFrameStats(capacity) {
  const frames = [];
  const mean = (key) => {
    const values = frames.map((f) => f[key]).filter((v) => v !== undefined);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : undefined;
  };
  return {
    push(ms, interval) {
      frames.push({ ms, interval });
      if (frames.length > capacity) frames.shift();
    },
    clear() {
      frames.length = 0;
    },
    ms: () => mean('ms'),
    fps: () => (mean('interval') ? 1000 / mean('interval') : undefined),
    intervals: () => frames.map((f) => f.interval ?? f.ms),
  };
}

/** `exact` is bit-identical; `close` differs by at most 2/255 in any channel. */
export function compareProbe(a, b) {
  let maxDelta = a.pixels.length === b.pixels.length ? 0 : 255;
  for (let i = 0; i < a.pixels.length; i++) {
    const d = Math.abs(a.pixels[i] - b.pixels[i]);
    if (d > maxDelta) maxDelta = d;
  }
  const state = maxDelta === 0 && a.hash === b.hash ? 'exact' : maxDelta <= 2 ? 'close' : 'differs';
  return { state, maxDelta };
}

export function availability({ simd, scalar }) {
  const blood = Boolean(simd || scalar);
  return { blood, toggle: Boolean(simd && scalar), forcedView: blood ? null : 'js' };
}

export function buildSummary({ url, rays, steps, width, height, blood, js, cores, browser }) {
  const lines = [
    'BLOODGLOW: CPU-only 2D global illumination, no WebGL',
    `${width}×${height} · ${rays} rays × ${steps} steps`,
    blood
      ? `Blood WASM (${variantName(blood.variant)}, ${formatKB(blood.raw)} / ${formatKB(blood.gzip ?? 0)} gz, ${blood.imports} imports, ${blood.allocs} allocs/f): ${fpsText(blood.fps)} · ${msText(blood.ms)}`
      : 'Blood WASM: not loaded',
    `Fair JS (Float32Array): ${formatJsHud({ fps: js.fps, ms: js.ms, bloodMs: blood?.ms })}`,
  ];
  if (cores || browser) lines.push([cores && `${cores} logical cores`, browser].filter(Boolean).join(' · '));
  lines.push(url);
  return lines.join('\n');
}

// ---------------------------------------------------------------- page

async function boot() {
  const $ = (id) => document.getElementById(id);
  let gi = null;
  try {
    gi = await import('./gi-engine-js.js');
  } catch {
    // Reported below; the controls still work so the page explains itself.
  }
  const W = gi?.W ?? 192;
  const H = gi?.H ?? 108;

  const stage = $('stage');
  const ctx = stage.getContext('2d', { alpha: false });
  const divider = $('divider');
  const scope = $('scope');
  const scopeCtx = scope.getContext('2d');

  const state = {
    split: DEFAULT_SPLIT,
    view: 'split',
    tool: 'neon',
    color: 'crimson',
    size: 'm',
    preset: 'atrium',
    simd: true,
    variants: { simd: null, scalar: null },
    wasm: 'loading',
    settings: { rays: 24, steps: 36, orb: true, bounce: true, temporal: true, paused: document.hidden },
  };
  let redraw = true;
  let rect = { x: 0, y: 0, w: 0, h: 0 };

  const makeSide = () => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    return { canvas, ctx: canvas.getContext('2d'), stats: createFrameStats(120), allocs: undefined, hash: undefined };
  };
  const sides = { blood: makeSide(), js: makeSide() };

  // ---- workers
  const epoch = Date.now();
  const workers = {};
  const send = (msg) => Object.values(workers).forEach((w) => w.postMessage(msg));

  function showStatus(text) {
    const pill = $('wasm-status');
    pill.textContent = text;
    pill.hidden = !text;
  }

  function onFrame(key, msg) {
    const side = sides[key];
    side.stats.push(msg.ms, msg.interval);
    side.hash = msg.hash;
    if (msg.allocs !== null) side.allocs = msg.allocs;
    if (msg.buffer) {
      side.ctx.putImageData(new ImageData(new Uint8ClampedArray(msg.buffer), W, H), 0, 0);
      workers[key]?.postMessage({ type: 'recycle', buffer: msg.buffer }, [msg.buffer]);
      redraw = true;
    }
  }

  function bloodUnavailable(reason) {
    state.wasm = 'unavailable';
    workers.blood?.terminate();
    delete workers.blood;
    state.view = availability({}).forcedView;
    showStatus('WASM binary not loaded: run script/build_wasm. Showing Fair JS only.');
    console.warn('Blood WASM unavailable:', reason);
    $('simd-toggle').disabled = true;
    $('trap-btn').disabled = true;
    setParity('PARITY · needs WASM', '');
    syncControls();
    layout();
  }

  function onMessage(key, { data }) {
    if (data.type === 'frame') onFrame(key, data);
    else if (data.type === 'parity') onParity(key, data);
    else if (data.type === 'wasmUnavailable') bloodUnavailable(data.reason);
    else if (data.type === 'trapResult') showTrap(data);
    else if (data.type === 'ready' && key === 'blood') {
      state.wasm = 'ready';
      state.variants = data.variants;
      state.simd = Boolean(data.variants.simd);
      $('simd-toggle').disabled = !availability(data.variants).toggle;
      $('trap-btn').disabled = false;
      syncControls();
    } else if (data.type === 'fatal') {
      if (key === 'blood') bloodUnavailable(data.message);
      else showStatus(`JS engine failed: ${data.message}`);
    }
  }

  function startWorkers() {
    const spawn = (key, url) => {
      const worker = new Worker(url, { type: 'module', name: `bloodglow-${key}` });
      worker.onmessage = (event) => onMessage(key, event);
      worker.onerror = (event) => onMessage(key, { data: { type: 'fatal', message: event.message || 'worker failed to start' } });
      workers[key] = worker;
    };
    spawn('blood', new URL('./worker-blood.js', import.meta.url));
    spawn('js', new URL('./worker-js.js', import.meta.url));
    send({ type: 'init', epoch, preset: state.preset, settings: state.settings });
  }

  // ---- parity probe
  let probeId = 0;
  let probeTimer;
  let probeResults = {};

  function setParity(text, verdict) {
    const el = $('parity');
    el.textContent = text;
    el.dataset.state = verdict;
  }

  // A probe costs the slower engine a visible hitch, so painting only marks the pill stale.
  function staleProbe() {
    if (!workers.blood) return;
    probeId++;
    setParity('PARITY · click to check', '');
  }

  function scheduleProbe() {
    if (!workers.blood) return;
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => {
      probeResults = {};
      setParity('PARITY · checking', '');
      send({ type: 'probe', id: ++probeId });
    }, 300);
  }

  function onParity(key, msg) {
    if (msg.id !== probeId) return;
    probeResults[key] = { hash: msg.hash, pixels: new Uint8Array(msg.buffer) };
    const { blood, js } = probeResults;
    if (!blood || !js) return;
    const { state: verdict, maxDelta } = compareProbe(blood, js);
    const hex = blood.hash.toString(16).padStart(8, '0');
    const text = {
      exact: `PARITY ✓ bit-exact · ${hex}`,
      close: `PARITY ✓ within ${maxDelta}/255 · ${hex}`,
      differs: `MISMATCH ✗ ${maxDelta}/255`,
    }[verdict];
    setParity(text, verdict);
  }

  // ---- drawing
  const dpr = () => Math.min(window.devicePixelRatio || 1, 2);

  function layout() {
    stage.width = Math.round(stage.clientWidth * dpr());
    stage.height = Math.round(stage.clientHeight * dpr());
    rect = fitRect(stage.clientWidth, stage.clientHeight, W, H);
    placeDivider();
    redraw = true;
  }

  function placeDivider() {
    const split = splitForView(state.view, state.split);
    const x = Math.min(stage.clientWidth, Math.max(0, rect.x + rect.w * split));
    divider.hidden = state.view !== 'split';
    divider.style.left = `${x}px`;
    divider.setAttribute('aria-valuenow', String(Math.round(state.split * 100)));
  }

  function drawScene(target, box, split) {
    const edge = box.x + box.w * split;
    target.imageSmoothingEnabled = true;
    target.imageSmoothingQuality = 'high';
    for (const [side, from, to] of [[sides.blood, box.x, edge], [sides.js, edge, box.x + box.w]]) {
      if (to - from <= 0) continue;
      target.save();
      target.beginPath();
      target.rect(from, box.y, to - from, box.h);
      target.clip();
      target.drawImage(side.canvas, box.x, box.y, box.w, box.h);
      target.restore();
    }
  }

  function draw() {
    if (redraw) {
      redraw = false;
      const k = dpr();
      ctx.fillStyle = '#050507';
      ctx.fillRect(0, 0, stage.width, stage.height);
      drawScene(ctx, { x: rect.x * k, y: rect.y * k, w: rect.w * k, h: rect.h * k }, splitForView(state.view, state.split));
    }
    requestAnimationFrame(draw);
  }

  function drawScope() {
    const { width, height } = scope;
    const traces = [[sides.blood, '#ff2244'], [sides.js, '#f59e0b']];
    const series = traces.map(([side]) => side.stats.intervals());
    const max = Math.max(33.4, ...series.flat()) * 1.1;
    scopeCtx.clearRect(0, 0, width, height);
    scopeCtx.fillStyle = 'rgba(244,244,245,0.25)';
    scopeCtx.fillRect(0, height - (16.7 / max) * height, width, 1);
    series.forEach((values, i) => {
      scopeCtx.strokeStyle = traces[i][1];
      scopeCtx.lineWidth = 2;
      scopeCtx.beginPath();
      values.forEach((v, n) => {
        const x = ((120 - values.length + n) / 119) * width;
        const y = height - (v / max) * height;
        if (n === 0) scopeCtx.moveTo(x, y);
        else scopeCtx.lineTo(x, y);
      });
      scopeCtx.stroke();
    });
  }

  // ---- HUD
  function bloodReading() {
    if (state.wasm !== 'ready') return null;
    const variant = state.simd ? 'simd' : 'scalar';
    const info = state.variants[variant] ?? {};
    return { variant, ...info, allocs: sides.blood.allocs, fps: sides.blood.stats.fps(), ms: sides.blood.stats.ms() };
  }

  const jsReading = () => ({ fps: sides.js.stats.fps(), ms: sides.js.stats.ms() });
  const bloodText = () => {
    const blood = bloodReading();
    if (blood) return formatBloodHud(blood);
    return state.wasm === 'loading' ? 'loading…' : 'not loaded';
  };
  const jsText = () => formatJsHud({ ...jsReading(), bloodMs: bloodReading()?.ms });
  const hex = (hash) => (hash === undefined ? '…' : `0x${hash.toString(16).padStart(8, '0')}`);

  function updateHud() {
    $('blood-stats').textContent = bloodText();
    $('js-stats').textContent = jsText();
    const allocs = sides.blood.allocs;
    $('alloc-counter').textContent = allocs === undefined ? 'waiting for WASM' : `${allocs} allocs/frame`;
    const imports = state.variants[state.simd ? 'simd' : 'scalar']?.imports;
    $('imports-count').textContent = imports === undefined ? 'waiting for WASM' : `${imports} imports`;
    $('frame-hashes').textContent = `Blood ${hex(sides.blood.hash)} · JS ${hex(sides.js.hash)}`;
    drawScope();
  }

  // ---- controls
  function syncControls() {
    const pressed = { rays: String(state.settings.rays), tool: state.tool, color: state.color, size: state.size, preset: state.preset, view: state.view };
    for (const [attr, value] of Object.entries(pressed)) {
      for (const button of document.querySelectorAll(`[data-${attr}]`)) {
        button.setAttribute('aria-pressed', String(button.dataset[attr] === value));
      }
    }
    for (const button of document.querySelectorAll('[data-view]')) {
      button.disabled = state.wasm === 'unavailable' && button.dataset.view !== 'js';
    }
    const simd = $('simd-toggle');
    simd.setAttribute('aria-pressed', String(state.simd && state.wasm !== 'unavailable'));
    simd.textContent = `SIMD128: ${state.wasm === 'unavailable' ? 'N/A' : state.simd ? 'ON' : 'OFF'}`;
    for (const key of ['orb', 'bounce', 'temporal']) {
      $(`${key}-toggle`).setAttribute('aria-pressed', String(state.settings[key]));
    }
  }

  function changeSettings(patch) {
    Object.assign(state.settings, patch);
    send({ type: 'settings', settings: patch });
  }

  const resetStats = () => Object.values(sides).forEach((side) => side.stats.clear());

  const actions = {
    rays(value) {
      changeSettings({ rays: Number(value) });
      resetStats();
      scheduleProbe();
    },
    preset(value) {
      state.preset = value;
      send({ type: 'preset', id: value });
      scheduleProbe();
    },
    tool(value) {
      state.tool = value;
    },
    color(value) {
      state.color = value;
      state.tool = 'neon';
    },
    size(value) {
      state.size = value;
    },
    view(value) {
      state.view = value;
      placeDivider();
      redraw = true;
    },
  };

  const commands = {
    'simd-toggle': () => {
      state.simd = !state.simd;
      workers.blood?.postMessage({ type: 'simd', on: state.simd });
      sides.blood.stats.clear();
      scheduleProbe();
    },
    'orb-toggle': () => changeSettings({ orb: !state.settings.orb }),
    'bounce-toggle': () => {
      changeSettings({ bounce: !state.settings.bounce });
      scheduleProbe();
    },
    'temporal-toggle': () => {
      changeSettings({ temporal: !state.settings.temporal });
      scheduleProbe();
    },
    parity: scheduleProbe,
    'prove-toggle': () => setDrawer($('drawer').hidden),
    'drawer-close': () => setDrawer(false),
    'trap-btn': () => {
      $('trap-output').textContent = 'Calling trigger_overflow_trap(2147483647, 1)…';
      workers.blood?.postMessage({ type: 'trap' });
    },
    'snapshot-btn': snapshot,
    'copy-btn': copyStats,
  };

  document.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    for (const attr of Object.keys(actions)) {
      if (attr in button.dataset) actions[attr](button.dataset[attr]);
    }
    commands[button.id]?.();
    syncControls();
  });

  function setDrawer(open) {
    $('drawer').hidden = !open;
    $('prove-toggle').setAttribute('aria-expanded', String(open));
    if (open) $('drawer-close').focus();
  }

  function showTrap({ trapped, message }) {
    $('trap-output').textContent = trapped
      ? `Caught ${message}\nBlood checks integer overflow in --release --opt 3 WASM by default, unless a function is annotated @overflow(wrap). The trap ran on a throwaway instance, so rendering never stopped.`
      : `No trap: ${message}`;
  }

  let toastTimer;
  function toast(text) {
    $('toast').textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($('toast').textContent = ''), 2500);
  }

  async function copyStats() {
    const text = buildSummary({
      url: location.href,
      rays: state.settings.rays,
      steps: state.settings.steps,
      width: W,
      height: H,
      blood: bloodReading(),
      js: jsReading(),
      cores: navigator.hardwareConcurrency,
      browser: navigator.userAgentData?.brands?.at(-1)?.brand,
    });
    $('summary-output').value = text;
    try {
      await navigator.clipboard.writeText(text);
      toast('Stats copied');
    } catch {
      setDrawer(true);
      $('summary-output').select();
      toast('Clipboard blocked: copy from the drawer');
    }
  }

  function snapshot() {
    const out = document.createElement('canvas');
    out.width = 1920;
    out.height = 1080;
    const g = out.getContext('2d');
    g.fillStyle = '#050507';
    g.fillRect(0, 0, out.width, out.height);
    const split = splitForView(state.view, state.split);
    drawScene(g, { x: 0, y: 0, w: out.width, h: out.height }, split);
    if (state.view === 'split') {
      const line = g.createLinearGradient(0, 0, 0, out.height);
      line.addColorStop(0, '#ff2244');
      line.addColorStop(1, '#f59e0b');
      g.fillStyle = line;
      g.fillRect(split * out.width - 2, 0, 4, out.height);
    }
    g.fillStyle = 'rgba(11,11,16,0.92)';
    g.fillRect(32, out.height - 168, out.width - 64, 136);
    g.font = '600 26px ui-monospace, Consolas, monospace';
    g.fillStyle = '#ff6b81';
    g.fillText(`BLOOD WASM  ${bloodText()}`, 60, out.height - 118);
    g.fillStyle = '#f59e0b';
    g.fillText(`FAIR JS  ${jsText()}`, 60, out.height - 80);
    g.fillStyle = '#a8a8b3';
    g.fillText(`BLOODGLOW · ${W}×${H} · ${state.settings.rays} rays · no WebGL`, 60, out.height - 46);
    out.toBlob((blob) => {
      if (!blob) return toast('Snapshot failed');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'bloodglow.png';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      toast('Snapshot saved');
    }, 'image/png');
  }

  // ---- painting
  let stroke = null;
  const cellAt = (event) => pointerToCell(event.clientX, event.clientY, rect, W, H);
  const paint = (stamps) => send({ type: 'stroke', stamps, ...stroke.brush });

  stage.addEventListener('contextmenu', (event) => event.preventDefault());
  stage.addEventListener('pointerdown', (event) => {
    if (stroke || (event.button !== 0 && event.button !== 2)) return;
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    stroke = { id: event.pointerId, last: cellAt(event), brush: brushFor(state.tool, state.color, state.size, event.button) };
    paint([stroke.last]);
  });
  stage.addEventListener('pointermove', (event) => {
    if (stroke?.id !== event.pointerId) return;
    const next = cellAt(event);
    paint(interpolateStroke(stroke.last, next, Math.max(1, stroke.brush.radius * 0.5)));
    stroke.last = next;
  });
  const endStroke = (event) => {
    if (stroke?.id !== event.pointerId) return;
    stroke = null;
    if (state.settings.temporal) staleProbe();
    else scheduleProbe();
  };
  stage.addEventListener('pointerup', endStroke);
  stage.addEventListener('pointercancel', endStroke);

  // ---- divider
  let dragging = false;
  const setSplit = (value) => {
    state.split = clampSplit(value);
    placeDivider();
    redraw = true;
  };
  divider.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    dragging = true;
    divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener('pointermove', (event) => {
    if (dragging) setSplit((event.clientX - rect.x) / rect.w);
  });
  const release = () => (dragging = false);
  divider.addEventListener('pointerup', release);
  divider.addEventListener('pointercancel', release);
  divider.addEventListener('keydown', (event) => {
    const next = { ArrowLeft: state.split - 0.02, ArrowRight: state.split + 0.02, Home: 0, End: 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setSplit(next);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setDrawer(false);
  });
  document.addEventListener('visibilitychange', () => {
    changeSettings({ paused: document.hidden });
    resetStats();
  });
  window.addEventListener('resize', layout);

  syncControls();
  layout();
  requestAnimationFrame(draw);
  setInterval(updateHud, 250);

  if (gi) {
    $('js-code').textContent = gi.renderGiFrameJs.toString();
    startWorkers();
    scheduleProbe();
  } else {
    showStatus('Engine module js/gi-engine-js.js failed to load.');
  }
}

if (typeof document !== 'undefined') boot();
