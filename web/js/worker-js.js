// Frame loop shared by both engine workers, plus the Fair JS backend.
//
// worker-blood.js imports the core from here, so the two sides do identical scene work
// (strokes, presets, orbiting orb, parity probe) and differ only in who runs the kernels.

export const DEFAULT_SETTINGS = Object.freeze({
  rays: 24,
  steps: 36,
  orb: true,
  bounce: true,
  temporal: true,
  paused: false,
});

export const EXPOSURE = 1.0;
export const BOUNCE_GAIN = 1.0;
export const TEMPORAL_BLEND = 0.25;
export const PHASES = 4;
const POOL_SIZE = 3;
const AIR_TRANS = 0.955;
const ORB_RADIUS = 2.5;
const ORB_COLOR = [3, 1.4, 1.8];

/** Every buffer an engine needs, allocated once: [name, TypedArray, element count]. */
export function planeLayout(gi) {
  const grid = gi.GRID_N;
  const px = gi.W * gi.H;
  const planes = (names, count) => names.map((name) => [name, Float32Array, count]);
  return [
    ...planes(['emitR', 'emitG', 'emitB', 'trans', 'baseR', 'baseG', 'baseB', 'baseT'], grid),
    ...planes(['bounceR', 'bounceG', 'bounceB', 'probeBounceR', 'probeBounceG', 'probeBounceB'], grid),
    ...planes(['accR', 'accG', 'accB', 'probeAccR', 'probeAccG', 'probeAccB'], px),
    ...Array.from({ length: PHASES }, (_, p) => [`rays${p}`, Int32Array, gi.MAX_RAYS * gi.MAX_STEPS]),
    ['fb', Uint8ClampedArray, px * 4],
  ];
}

/** Groups the flat views into the scene and light sets the frame loop works with. */
export function groupViews(v) {
  v.rays = Array.from({ length: PHASES }, (_, p) => v[`rays${p}`]);
  return {
    views: v,
    live: { r: v.emitR, g: v.emitG, b: v.emitB, t: v.trans },
    base: { r: v.baseR, g: v.baseG, b: v.baseB, t: v.baseT },
    main: { br: v.bounceR, bg: v.bounceG, bb: v.bounceB, ar: v.accR, ag: v.accG, ab: v.accB },
    probe: { br: v.probeBounceR, bg: v.probeBounceG, bb: v.probeBounceB, ar: v.probeAccR, ag: v.probeAccG, ab: v.probeAccB },
  };
}

/** The Fair JS engine: gi-engine-js kernels over flat Float32Arrays. */
export function createJsBackend(gi) {
  const views = Object.fromEntries(planeLayout(gi).map(([name, Type, count]) => [name, new Type(count)]));
  const groups = groupViews(views);
  return {
    ...groups,
    kind: 'js',
    paint(s, cx, cy, radius, r, g, b, trans, mode) {
      gi.paintBrushJs(s.r, s.g, s.b, s.t, gi.STRIDE, gi.PAD, gi.W, gi.H, cx, cy, radius, r, g, b, trans, mode);
    },
    render(s, l, rays, nRays, nSteps, blend, gain) {
      gi.renderGiFrameJs(s.r, s.g, s.b, s.t, l.br, l.bg, l.bb, l.ar, l.ag, l.ab, rays,
        gi.W, gi.H, gi.STRIDE, gi.PAD, nRays, nSteps, blend, gain);
    },
    tonemap(s, l, exposure) {
      return gi.tonemapRgbaJs(l.ar, l.ag, l.ab, s.r, s.g, s.b, s.t, views.fb,
        gi.W, gi.H, gi.STRIDE, gi.PAD, exposure) >>> 0;
    },
    heapAllocs: () => null,
  };
}

/** Orb position in interior cells, a pure function of shared wall-clock seconds. */
export function orbPosition(t, w, h) {
  return {
    x: w * (0.5 + 0.3 * Math.cos(t * 0.9)),
    y: h * (0.5 + 0.28 * Math.sin(t * 1.35)),
  };
}

export function createEngineCore({
  gi,
  backends,
  active,
  post,
  wallClock = () => Date.now(),
  perfClock = () => performance.now(),
}) {
  const { W, H, STRIDE, PAD } = gi;
  const bytes = W * H * 4;
  const pool = Array.from({ length: POOL_SIZE }, () => new ArrayBuffer(bytes));
  const settings = { ...DEFAULT_SETTINGS };
  const orbBox = { x0: 0, x1: -1, y0: 0, y1: -1 };
  let name = active;
  let be = backends[name];
  let offsets = [];
  let epoch = 0;
  let ready = false;
  let dirty = true;
  let fresh = true;
  let frame = 0;
  let lastStart;

  function buildRays() {
    const count = settings.rays * settings.steps;
    offsets = be.views.rays.map((view, phase) => {
      const slice = view.subarray(0, count);
      gi.buildRayOffsets(settings.rays, settings.steps, STRIDE, phase, slice);
      return slice;
    });
  }

  function loadPreset(id) {
    gi.populatePreset(id, be.base.r, be.base.g, be.base.b, be.base.t);
    for (const plane of Object.values(be.main)) plane.fill(0);
    dirty = true;
    fresh = true;
    frame = 0;
  }

  // live = base + orb. Only the orb's old bounding box is restored unless the base changed.
  function syncLive(t) {
    const { live, base } = be;
    if (dirty) {
      live.r.set(base.r);
      live.g.set(base.g);
      live.b.set(base.b);
      live.t.set(base.t);
      dirty = false;
    } else {
      for (let y = orbBox.y0; y <= orbBox.y1; y++) {
        for (let x = orbBox.x0, i = (y + PAD) * STRIDE + PAD + x; x <= orbBox.x1; x++, i++) {
          live.r[i] = base.r[i];
          live.g[i] = base.g[i];
          live.b[i] = base.b[i];
          live.t[i] = base.t[i];
        }
      }
    }
    orbBox.y1 = -1;
    if (!settings.orb) return;
    const { x, y } = orbPosition(t, W, H);
    be.paint(live, x, y, ORB_RADIUS, ORB_COLOR[0], ORB_COLOR[1], ORB_COLOR[2], AIR_TRANS, 0);
    orbBox.x0 = Math.max(0, Math.floor(x - ORB_RADIUS));
    orbBox.x1 = Math.min(W - 1, Math.ceil(x + ORB_RADIUS));
    orbBox.y0 = Math.max(0, Math.floor(y - ORB_RADIUS));
    orbBox.y1 = Math.min(H - 1, Math.ceil(y + ORB_RADIUS));
  }

  const gain = () => (settings.bounce ? BOUNCE_GAIN : 0);

  function switchTo(next) {
    if (!backends[next] || next === name) return;
    const from = be;
    name = next;
    be = backends[next];
    for (const set of ['base', 'main']) {
      for (const key of Object.keys(from[set])) be[set][key].set(from[set][key]);
    }
    buildRays();
    dirty = true;
  }

  // A deterministic re-render of the current scene, without the orb and from clean
  // scratch buffers, so two engines can be compared pixel for pixel.
  function probe(id) {
    for (const plane of Object.values(be.probe)) plane.fill(0);
    for (let pass = 0; pass < 2; pass++) {
      be.render(be.base, be.probe, offsets[0], settings.rays, settings.steps, 1, gain());
    }
    const hash = be.tonemap(be.base, be.probe, EXPOSURE);
    const buffer = be.views.fb.slice().buffer;
    post({ type: 'parity', id, hash, engine: name, buffer }, [buffer]);
    lastStart = undefined; // the probe's time is not a frame interval
  }

  const handlers = {
    init(msg) {
      epoch = msg.epoch;
      Object.assign(settings, msg.settings);
      buildRays();
      loadPreset(msg.preset);
      ready = true;
    },
    settings(msg) {
      const { rays, steps } = settings;
      Object.assign(settings, msg.settings);
      if (settings.rays !== rays || settings.steps !== steps) {
        buildRays();
        fresh = true;
      }
      if (settings.paused) lastStart = undefined;
    },
    preset(msg) {
      loadPreset(msg.id);
    },
    stroke({ stamps, radius, color, trans, mode }) {
      for (const p of stamps) be.paint(be.base, p.x, p.y, radius, color[0], color[1], color[2], trans, mode);
      dirty = true;
    },
    simd(msg) {
      switchTo(msg.on ? 'simd' : 'scalar');
    },
    probe(msg) {
      probe(msg.id);
    },
    recycle({ buffer }) {
      if (buffer.byteLength === bytes && pool.length < POOL_SIZE) pool.push(buffer);
    },
  };

  return {
    get paused() {
      return !ready || settings.paused;
    },
    get active() {
      return name;
    },
    handle(msg) {
      if (!Object.hasOwn(handlers, msg.type)) return false;
      handlers[msg.type](msg);
      return true;
    },
    step() {
      syncLive((wallClock() - epoch) / 1000);
      const phase = settings.temporal ? frame % PHASES : 0;
      const blend = settings.temporal && !fresh ? TEMPORAL_BLEND : 1;
      const before = be.heapAllocs();
      const start = perfClock();
      be.render(be.live, be.main, offsets[phase], settings.rays, settings.steps, blend, gain());
      const hash = be.tonemap(be.live, be.main, EXPOSURE);
      const ms = perfClock() - start;
      const allocs = before === null ? null : Number(be.heapAllocs() - before);
      frame++;
      fresh = false;
      const msg = {
        type: 'frame',
        engine: name,
        ms,
        interval: lastStart === undefined ? undefined : start - lastStart,
        hash,
        allocs,
      };
      lastStart = start;
      // No free buffer means the page is behind: report the frame, skip its pixels, keep going.
      const buffer = pool.pop();
      if (!buffer) {
        post(msg);
        return;
      }
      new Uint8Array(buffer).set(be.views.fb);
      msg.buffer = buffer;
      post(msg, [buffer]);
    },
  };
}

/**
 * Runs a core inside a dedicated worker. `boot` resolves to the core (or null if the
 * engine cannot run); messages that arrive while it loads are replayed in order.
 * The loop yields through a MessageChannel so strokes and toggles are handled between
 * frames without setTimeout's clamp. Returns a function that stops the loop for good.
 */
export function startWorker(scope, boot, onOther = () => {}) {
  const queue = [];
  const channel = new MessageChannel();
  let core;
  let running = false;

  const fail = (err) => scope.postMessage({ type: 'fatal', message: String(err?.message ?? err) });
  const schedule = () => {
    if (running || !core || core.paused) return;
    running = true;
    channel.port2.postMessage(0);
  };
  const dispatch = (msg) => {
    try {
      if (!core.handle(msg)) onOther(msg);
      schedule();
    } catch (err) {
      fail(err);
    }
  };

  channel.port1.onmessage = () => {
    running = false;
    if (core.paused) return;
    try {
      core.step();
    } catch (err) {
      fail(err);
      return;
    }
    schedule();
  };
  scope.onmessage = ({ data }) => (core ? dispatch(data) : queue.push(data));
  boot().then((booted) => {
    core = booted;
    if (core) queue.splice(0).forEach(dispatch);
  }, fail);
  return () => channel.port1.close();
}

if (globalThis.name === 'bloodglow-js') {
  const post = (msg, transfer) => globalThis.postMessage(msg, transfer ?? []);
  startWorker(globalThis, async () => {
    const gi = await import('./gi-engine-js.js');
    const core = createEngineCore({ gi, backends: { js: createJsBackend(gi) }, active: 'js', post });
    post({ type: 'ready' });
    return core;
  });
}
