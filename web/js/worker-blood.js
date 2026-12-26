// Worker 1: the Blood WASM engine (SIMD128 and scalar builds of the same source).

import { createEngineCore, groupViews, planeLayout, startWorker } from './worker-js.js';

export const VARIANTS = ['simd', 'scalar'];

async function gzipSize(bytes) {
  if (typeof CompressionStream === 'undefined') return undefined;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return (await new Response(stream).arrayBuffer()).byteLength;
}

/** Fetches and compiles one build. Never throws: a failure is reported in `error`. */
export async function loadWasm(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const module = await WebAssembly.compile(bytes);
    return {
      module,
      raw: bytes.byteLength,
      gzip: await gzipSize(bytes),
      imports: WebAssembly.Module.imports(module).length,
    };
  } catch (err) {
    return { module: null, error: String(err?.message ?? err) };
  }
}

/** A fresh instance. The binaries import nothing. */
export function instantiate(module) {
  const { exports } = new WebAssembly.Instance(module, {});
  exports.__wasm_call_ctors?.();
  return exports;
}

/**
 * The frozen ABI: every slice is passed as (byte pointer, element count). All buffers are
 * allocated before any view is created, because growing memory detaches earlier views.
 */
export function createWasmBackend(kind, e, gi) {
  const layout = planeLayout(gi);
  const pointers = layout.map(([name, Type, count]) => {
    const ptr = e.blood_alloc(count * Type.BYTES_PER_ELEMENT, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc failed for ${name}`);
    return ptr;
  });
  const views = Object.fromEntries(layout.map(([name, Type, count], i) => {
    const view = new Type(e.memory.buffer, pointers[i], count);
    view.fill(0);
    return [name, view];
  }));
  const groups = groupViews(views);
  const p = (view) => view.byteOffset;

  return {
    ...groups,
    kind,
    paint(s, cx, cy, radius, r, g, b, trans, mode) {
      e.paint_brush(
        p(s.r), s.r.length, p(s.g), s.g.length, p(s.b), s.b.length, p(s.t), s.t.length,
        gi.STRIDE, gi.PAD, gi.W, gi.H, cx, cy, radius, r, g, b, trans, mode);
    },
    render(s, l, rays, nRays, nSteps, blend, gain) {
      e.render_gi_frame(
        p(s.r), s.r.length, p(s.g), s.g.length, p(s.b), s.b.length, p(s.t), s.t.length,
        p(l.br), l.br.length, p(l.bg), l.bg.length, p(l.bb), l.bb.length,
        p(l.ar), l.ar.length, p(l.ag), l.ag.length, p(l.ab), l.ab.length,
        p(rays), rays.length,
        gi.W, gi.H, gi.STRIDE, gi.PAD, nRays, nSteps, blend, gain);
    },
    tonemap(s, l, exposure) {
      return e.tonemap_rgba(
        p(l.ar), l.ar.length, p(l.ag), l.ag.length, p(l.ab), l.ab.length,
        p(s.r), s.r.length, p(s.g), s.g.length, p(s.b), s.b.length, p(s.t), s.t.length,
        p(views.fb), views.fb.length,
        gi.W, gi.H, gi.STRIDE, gi.PAD, exposure) >>> 0;
    },
    heapAllocs: () => e.probe_heap_allocs(),
  };
}

/**
 * Calls the deliberately checked addition with i32::MAX + 1 on a throwaway instance, so a
 * trap can never leave the rendering instance half unwound.
 */
export function runTrap(module) {
  try {
    const value = instantiate(module).trigger_overflow_trap(2147483647, 1);
    return { trapped: false, message: `returned ${value}; this binary did not trap` };
  } catch (err) {
    return { trapped: err instanceof WebAssembly.RuntimeError, message: `${err.name}: ${err.message}` };
  }
}

async function loadManifest(url) {
  try {
    const res = await fetch(url);
    return res.ok ? await res.json() : {};
  } catch {
    return {};
  }
}

async function boot(post, modules) {
  const gi = await import('./gi-engine-js.js');
  const wasm = (file) => new URL(`../wasm/${file}`, import.meta.url);
  const [manifest, ...loaded] = await Promise.all([
    loadManifest(wasm('manifest.json')),
    ...VARIANTS.map((v) => loadWasm(wasm(`bloodglow_${v}.wasm`))),
  ]);

  const backends = {};
  const variants = {};
  const errors = [];
  VARIANTS.forEach((v, i) => {
    const info = loaded[i];
    try {
      if (!info.module) throw new Error(info.error);
      backends[v] = createWasmBackend(v, instantiate(info.module), gi);
      modules[v] = info.module;
      // The manifest's gzip -9 size, but only if it describes the bytes actually served.
      const listed = manifest[v]?.rawBytes === info.raw ? manifest[v].gzipBytes : undefined;
      variants[v] = { raw: info.raw, gzip: listed ?? info.gzip, imports: info.imports };
    } catch (err) {
      variants[v] = null;
      errors.push(`${v}: ${err.message}`);
    }
  });

  const active = VARIANTS.find((v) => backends[v]);
  if (!active) {
    post({ type: 'wasmUnavailable', reason: errors.join('; ') });
    return null;
  }
  const core = createEngineCore({ gi, backends, active, post });
  post({ type: 'ready', variants });
  return core;
}

if (globalThis.name === 'bloodglow-blood') {
  const post = (msg, transfer) => globalThis.postMessage(msg, transfer ?? []);
  const modules = {};
  let simd = true;
  startWorker(
    globalThis,
    async () => {
      const core = await boot(post, modules);
      if (core) simd = core.active === 'simd';
      return core && {
        get paused() {
          return core.paused;
        },
        step: () => core.step(),
        handle(msg) {
          if (msg.type === 'simd') simd = msg.on;
          return core.handle(msg);
        },
      };
    },
    (msg) => {
      if (msg.type !== 'trap') return;
      const module = modules[simd ? 'simd' : 'scalar'] ?? modules.simd ?? modules.scalar;
      post({ type: 'trapResult', ...runTrap(module) });
    },
  );
}
