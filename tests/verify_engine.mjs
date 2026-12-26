// Gate for the BLOODGLOW engines: committed binaries, SIMD codegen, zero allocations, the
// overflow trap, three-way parity and a real benchmark. Node built-ins only.
import nodeTest from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { gzipSync } from 'node:zlib'
import * as gi from '../web/js/gi-engine-js.js'

// The benchmark reloads this file in workers, which must not register the tests again.
const test = isMainThread ? nodeTest : () => {}
const { W, H, STRIDE, PAD, GRID_N, MAX_RAYS, MAX_STEPS } = gi
const KINDS = ['simd', 'scalar']
const EXPORTS = [
  'render_gi_frame', 'tonemap_rgba', 'paint_brush', 'probe_heap_allocs', 'trigger_overflow_trap',
]

const wasmPath = (file) => fileURLToPath(new URL(`../web/wasm/${file}`, import.meta.url))
const manifest = JSON.parse(readFileSync(wasmPath('manifest.json'), 'utf8'))
const binaries = Object.fromEntries(KINDS.map((k) => [k, readFileSync(wasmPath(`bloodglow_${k}.wasm`))]))
const modules = Object.fromEntries(KINDS.map((k) => [k, new WebAssembly.Module(binaries[k])]))

function instantiate(kind) {
  const { exports } = new WebAssembly.Instance(modules[kind], {})
  exports.__wasm_call_ctors?.()
  return exports
}

// ---- one interface over the three engines ----------------------------------------------

const LAYOUT = [
  ...['er', 'eg', 'eb', 't', 'br', 'bg', 'bb'].map((n) => [n, Float32Array, GRID_N]),
  ...['ar', 'ag', 'ab'].map((n) => [n, Float32Array, W * H]),
  ['rays', Int32Array, MAX_RAYS * MAX_STEPS],
  ['fb', Uint8ClampedArray, W * H * 4],
]

function jsEngine() {
  const v = Object.fromEntries(LAYOUT.map(([name, Type, n]) => [name, new Type(n)]))
  return {
    v,
    paint: (cx, cy, radius, r, g, b, trans, mode) =>
      gi.paintBrushJs(v.er, v.eg, v.eb, v.t, STRIDE, PAD, W, H, cx, cy, radius, r, g, b, trans, mode),
    render: (nRays, nSteps, blend, gain) =>
      gi.renderGiFrameJs(v.er, v.eg, v.eb, v.t, v.br, v.bg, v.bb, v.ar, v.ag, v.ab,
        v.rays.subarray(0, nRays * nSteps), W, H, STRIDE, PAD, nRays, nSteps, blend, gain),
    tonemap: (exposure) =>
      gi.tonemapRgbaJs(v.ar, v.ag, v.ab, v.er, v.eg, v.eb, v.t, v.fb, W, H, STRIDE, PAD, exposure),
  }
}

function wasmEngine(kind) {
  const e = instantiate(kind)
  // Allocate everything before creating any view: growing memory detaches earlier views.
  const pointers = LAYOUT.map(([name, Type, n]) => {
    const ptr = e.blood_alloc(n * Type.BYTES_PER_ELEMENT, 16) >>> 0
    assert.notEqual(ptr, 0, `blood_alloc failed for ${name}`)
    return ptr
  })
  const v = Object.fromEntries(
    LAYOUT.map(([name, Type, n], i) => [name, new Type(e.memory.buffer, pointers[i], n).fill(0)]))
  const s = (view) => [view.byteOffset, view.length]
  return {
    v,
    e,
    paint: (cx, cy, radius, r, g, b, trans, mode) =>
      e.paint_brush(...s(v.er), ...s(v.eg), ...s(v.eb), ...s(v.t),
        STRIDE, PAD, W, H, cx, cy, radius, r, g, b, trans, mode) >>> 0,
    render: (nRays, nSteps, blend, gain) =>
      e.render_gi_frame(...s(v.er), ...s(v.eg), ...s(v.eb), ...s(v.t),
        ...s(v.br), ...s(v.bg), ...s(v.bb), ...s(v.ar), ...s(v.ag), ...s(v.ab),
        v.rays.byteOffset, nRays * nSteps, W, H, STRIDE, PAD, nRays, nSteps, blend, gain) >>> 0,
    tonemap: (exposure) =>
      e.tonemap_rgba(...s(v.ar), ...s(v.ag), ...s(v.ab), ...s(v.er), ...s(v.eg), ...s(v.eb),
        ...s(v.t), ...s(v.fb), W, H, STRIDE, PAD, exposure) >>> 0,
  }
}

const allEngines = () => ({ simd: wasmEngine('simd'), scalar: wasmEngine('scalar'), js: jsEngine() })

// One stroke per brush mode, plus fractional and off-canvas stamps.
const STROKES = [
  [20.5, 30.25, 4.5, 1.6, 0.21, 0.42, 0.955, 0],
  [96, 54, 6, 0, 0, 0, 0, 1],
  [130.75, 70.5, 9.3, 0.0, 0.45, 0.5, 0.78, 2],
  [62, 30, 5, 0, 0, 0, 0.955, 3],
  [-3, -3, 7.5, 2.4, 1.5, 1.7, 0.955, 0],
  [191.5, 107.5, 3, 0.9, 0.9, 0.2, 0.955, 0],
  [50, 50, 8, 1, 1, 1, 0.5, 7],
]

function maxAbsError(a, b) {
  assert.equal(a.length, b.length)
  let worst = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i])
    if (!(d <= worst)) worst = d // also catches NaN
  }
  return worst
}

// ---- binaries --------------------------------------------------------------------------

test('binaries match the manifest and stay inside the size budget', () => {
  assert.deepEqual(Object.keys(manifest), KINDS)
  for (const kind of KINDS) {
    const bytes = binaries[kind]
    const entry = manifest[kind]
    assert.equal(entry.file, `bloodglow_${kind}.wasm`)
    assert.equal(entry.rawBytes, bytes.length, `${kind} raw size: rerun script/build_wasm`)
    assert.equal(entry.gzipBytes, gzipSync(bytes, { level: 9 }).length, `${kind} gzip size`)
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'), `${kind} sha256`)
    assert.ok(entry.rawBytes < 12 * 1024, `${kind} is ${entry.rawBytes} B raw, over 12 KB`)
    assert.ok(entry.gzipBytes < 5 * 1024, `${kind} is ${entry.gzipBytes} B gzipped, over 5 KB`)
    console.log(`  ${kind}: ${entry.rawBytes} B raw, ${entry.gzipBytes} B gzip-9`)
  }
})

test('binaries import nothing and export the frozen ABI', () => {
  for (const kind of KINDS) {
    assert.deepEqual(WebAssembly.Module.imports(modules[kind]), [])
    const names = WebAssembly.Module.exports(modules[kind]).map((x) => x.name)
    for (const name of ['memory', 'blood_alloc', 'blood_free', ...EXPORTS]) {
      assert.ok(names.includes(name), `${kind} lacks export ${name}`)
    }
    const e = instantiate(kind)
    // Each slice lowers to (pointer, element count).
    assert.equal(e.render_gi_frame.length, 30)
    assert.equal(e.tonemap_rgba.length, 21)
    assert.equal(e.paint_brush.length, 20)
  }
})

// ---- codegen ---------------------------------------------------------------------------

const objdump = [
  process.env.LLVM_OBJDUMP, 'llvm-objdump', 'C:\\Program Files\\LLVM\\bin\\llvm-objdump.exe',
].filter(Boolean).find((bin) => {
  try {
    execFileSync(bin, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})

function disassemble(kind) {
  const text = execFileSync(objdump, ['-d', wasmPath(`bloodglow_${kind}.wasm`)],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const bodies = new Map()
  let body = null
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^[0-9a-f]+ <(.*)>:$/)
    if (head) {
      body = []
      if (head[1]) bodies.set(head[1], body)
    } else {
      body?.push(line)
    }
  }
  return { text, bodies }
}

const count = (lines, pattern) => lines.filter((l) => pattern.test(l)).length
const VECTOR_OP = /\b(v128|i8x16|i16x8|i32x4|i64x2|f32x4|f64x2)\./
const LANE_OP = /\b(extract_lane|replace_lane)\b/

test('SIMD build marches in native v128 with no lane scalarisation; scalar build has none',
  { skip: !objdump && 'llvm-objdump not found' }, () => {
    const simd = disassemble('simd')
    const march = simd.bodies.get('render_gi_frame')
    assert.ok(march, 'render_gi_frame not found in the disassembly')
    const vectorOps = count(march, VECTOR_OP)
    assert.ok(vectorOps >= 20, `only ${vectorOps} vector ops in render_gi_frame`)
    assert.equal(count(march, LANE_OP), 0, 'render_gi_frame scalarises vector lanes')
    const scalar = disassemble('scalar')
    assert.equal(count(scalar.text.split('\n'), VECTOR_OP), 0)
    console.log(`  render_gi_frame: ${vectorOps} v128 ops, 0 extract_lane/replace_lane; `
      + 'scalar build: 0 v128 ops')
  })

// ---- runtime guarantees ----------------------------------------------------------------

test('painting, rendering and tonemapping allocate nothing on the WASM heap', () => {
  for (const kind of KINDS) {
    const engine = wasmEngine(kind)
    gi.populatePreset('atrium', engine.v.er, engine.v.eg, engine.v.eb, engine.v.t)
    gi.buildRayOffsets(24, 36, STRIDE, 0, engine.v.rays.subarray(0, 24 * 36))
    const before = engine.e.probe_heap_allocs()
    for (let i = 0; i < 10; i++) {
      engine.paint(20 + i * 9, 50, 3, 1.6, 0.2, 0.4, 0.955, 0)
      engine.render(24, 36, i === 0 ? 1 : 0.25, 1)
      engine.tonemap(1.6)
    }
    assert.equal(engine.e.probe_heap_allocs() - before, 0n, `${kind} allocated during frames`)
  }
})

test('checked overflow traps in the release binaries', () => {
  for (const kind of KINDS) {
    const e = instantiate(kind)
    assert.equal(e.trigger_overflow_trap(20, 22), 42)
    assert.throws(() => e.trigger_overflow_trap(2147483647, 1), WebAssembly.RuntimeError)
  }
})

// ---- shared scene code -----------------------------------------------------------------

test('ray offsets stay inside the padding and rotate by phase', () => {
  const zero = gi.buildRayOffsets(4, 3, STRIDE, 0)
  assert.deepEqual([...zero], [1, 2, 3, STRIDE, 2 * STRIDE, 3 * STRIDE, -1, -2, -3,
    -STRIDE, -2 * STRIDE, -3 * STRIDE])
  assert.deepEqual([...gi.buildRayOffsets(4, 3, STRIDE, 4)], [...zero])
  assert.notDeepEqual([...gi.buildRayOffsets(4, 40, STRIDE, 1)], [...gi.buildRayOffsets(4, 40, STRIDE, 0)])
  const out = new Int32Array(MAX_RAYS * MAX_STEPS)
  for (let phase = 0; phase < 4; phase++) {
    assert.equal(gi.buildRayOffsets(MAX_RAYS, MAX_STEPS, STRIDE, phase, out), out)
    for (const off of out) {
      const dy = Math.round(off / STRIDE)
      assert.ok(Math.abs(dy) <= PAD && Math.abs(off - dy * STRIDE) <= PAD, `offset ${off}`)
    }
  }
})

test('every preset is described, keeps a dark opaque border and unknown ids are refused', () => {
  assert.deepEqual(gi.PRESET_META.map((m) => m.id), gi.PRESETS)
  const planes = () => [0, 1, 2, 3].map(() => new Float32Array(GRID_N).fill(9))
  for (const id of gi.PRESETS) {
    const [er, eg, eb, t] = planes()
    gi.populatePreset(id, er, eg, eb, t)
    let lamps = 0
    for (let i = 0; i < GRID_N; i++) {
      const x = (i % STRIDE) - PAD
      const y = Math.floor(i / STRIDE) - PAD
      if (x < 0 || y < 0 || x >= W || y >= H) assert.equal(er[i] + eg[i] + eb[i] + t[i], 0)
      else if (er[i] + eg[i] + eb[i] > 0) lamps++
    }
    assert.equal(lamps > 0, id !== 'clear', `${id} has ${lamps} lit cells`)
  }
  assert.throws(() => gi.populatePreset('nope', ...planes()), /unknown preset/)
})

// ---- parity ----------------------------------------------------------------------------

const PARITY_RUNS = [
  ...gi.PRESETS.map((preset) => ({ preset, nRays: 24, nSteps: 36, gain: 1 })),
  { preset: 'atrium', nRays: 48, nSteps: 40, gain: 0 },
  { preset: 'labyrinth', nRays: 12, nSteps: 32, gain: 0.6 },
]

test('SIMD matches scalar bit for bit and Fair JS within 1e-4 and 1 RGBA step', () => {
  const worst = { scalar: 0, scalarRgba: 0, js: 0, jsRgba: 0 }
  for (const { preset, nRays, nSteps, gain } of PARITY_RUNS) {
    const engines = allEngines()
    const { simd, scalar, js } = engines
    for (const engine of Object.values(engines)) {
      gi.populatePreset(preset, engine.v.er, engine.v.eg, engine.v.eb, engine.v.t)
    }
    for (const stroke of STROKES) {
      const changed = js.paint(...stroke)
      assert.equal(simd.paint(...stroke), changed, `${preset} brush mode ${stroke[7]}`)
      assert.equal(scalar.paint(...stroke), changed)
      assert.equal(changed > 0, stroke[7] <= 3)
    }
    const hashes = new Set()
    for (let frame = 0; frame < 5; frame++) {
      const results = Object.values(engines).map((engine) => {
        gi.buildRayOffsets(nRays, nSteps, STRIDE, frame % 4, engine.v.rays.subarray(0, nRays * nSteps))
        assert.equal(engine.render(nRays, nSteps, frame === 0 ? 1 : 0.25, gain), W * H)
        return engine.tonemap(1.6)
      })
      assert.equal(results[1], results[0], `${preset} frame ${frame}: SIMD/scalar checksum`)
      hashes.add(results[0])
      for (const [other, key] of [[scalar, 'scalar'], [js, 'js']]) {
        for (const plane of ['er', 'eg', 'eb', 't', 'br', 'bg', 'bb', 'ar', 'ag', 'ab']) {
          worst[key] = Math.max(worst[key], maxAbsError(simd.v[plane], other.v[plane]))
        }
        const rgba = `${key}Rgba`
        worst[rgba] = Math.max(worst[rgba], maxAbsError(simd.v.fb, other.v.fb))
      }
    }
    assert.ok(hashes.size > 1, `${preset} never changed: the frames are not being rendered`)
    assert.ok(simd.v.fb.some((b, i) => i % 4 !== 3 && b > 64), `${preset} rendered black`)
  }
  console.log(`  max abs error: simd/scalar ${worst.scalar.toExponential(2)} `
    + `(${worst.scalarRgba} LSB), simd/js ${worst.js.toExponential(2)} (${worst.jsRgba} LSB)`)
  assert.equal(worst.scalar, 0)
  assert.equal(worst.scalarRgba, 0)
  assert.ok(worst.js < 1e-4, `Fair JS drifted by ${worst.js}`)
  assert.ok(worst.jsRgba <= 1, `Fair JS pixels differ by ${worst.jsRgba}`)
})

test('given the same planes, the JS tonemap matches WASM byte for byte', () => {
  const simd = wasmEngine('simd')
  const js = jsEngine()
  for (const preset of gi.PRESETS) {
    gi.populatePreset(preset, simd.v.er, simd.v.eg, simd.v.eb, simd.v.t)
    for (const stroke of STROKES) simd.paint(...stroke)
    gi.buildRayOffsets(24, 36, STRIDE, 0, simd.v.rays.subarray(0, 24 * 36))
    simd.render(24, 36, 1, 1)
    simd.render(24, 36, 0.25, 1)
    for (const plane of ['er', 'eg', 'eb', 't', 'ar', 'ag', 'ab']) js.v[plane].set(simd.v[plane])
    for (const exposure of [0.35, 1, 1.6, 4.2]) {
      assert.equal(js.tonemap(exposure), simd.tonemap(exposure), `${preset} checksum at ${exposure}`)
      assert.equal(maxAbsError(js.v.fb, simd.v.fb), 0, `${preset} pixels at ${exposure}`)
    }
  }
})

// ---- benchmark -------------------------------------------------------------------------

// Each engine runs in its own worker, as on the page. In a shared isolate the WASM engines'
// memory growth detaches buffers, which slows every typed array the Fair JS engine touches.
function benchWorker(name) {
  const engine = name === 'js' ? jsEngine() : wasmEngine(name)
  gi.populatePreset('atrium', engine.v.er, engine.v.eg, engine.v.eb, engine.v.t)
  gi.buildRayOffsets(24, 36, STRIDE, 0, engine.v.rays.subarray(0, 24 * 36))
  parentPort.on('message', () => {
    const start = performance.now()
    engine.render(24, 36, 0.25, 1)
    const marched = performance.now()
    engine.tonemap(1.6)
    parentPort.postMessage({ march: marched - start, frame: performance.now() - start })
  })
  parentPort.postMessage('ready')
}

if (!isMainThread) benchWorker(workerData)

test('SIMD128 beats both the scalar build and Fair JS', async (t) => {
  const names = ['simd', 'scalar', 'js']
  const workers = names.map((name) => new Worker(new URL(import.meta.url), { workerData: name }))
  t.after(() => Promise.all(workers.map((w) => w.terminate())))
  await Promise.all(workers.map((w) => once(w, 'message')))
  const times = names.map(() => [])
  // Interleaved rounds, so background load lands on all three engines alike.
  for (let round = -3; round < 15; round++) {
    for (const [i, worker] of workers.entries()) {
      worker.postMessage('frame')
      const [sample] = await once(worker, 'message')
      if (round >= 0) times[i].push(sample)
    }
  }
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
  const [simd, scalar, js] = times.map((samples) => ({
    march: median(samples.map((s) => s.march)),
    frame: median(samples.map((s) => s.frame)),
  }))
  console.log(`  atrium ${W}x${H}, 24 rays x 36 steps, median of 15 (Node ${process.version})`)
  for (const [label, r] of [['Blood SIMD128', simd], ['Blood scalar', scalar], ['Fair JS', js]]) {
    console.log(`  ${label.padEnd(14)} march ${r.march.toFixed(2)} ms, frame ${r.frame.toFixed(2)} ms, `
      + `${(1000 / r.frame).toFixed(1)} FPS, ${(r.frame / simd.frame).toFixed(2)}x SIMD frame time`)
  }
  for (const [name, other] of [['scalar', scalar], ['Fair JS', js]]) {
    assert.ok(simd.march < other.march, `SIMD march is not faster than ${name}`)
    assert.ok(simd.frame < other.frame, `SIMD frame is not faster than ${name}`)
  }
})
