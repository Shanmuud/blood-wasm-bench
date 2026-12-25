// Everything in the benchmark that does not touch the DOM:
// the dataset generator, the pure-JS kernels, the Blood WASM bridge and the timing maths.

export const DEFAULT_SEED = 0x1337beef;
export const WASM_URL = './blood_bench.wasm';
export const WARMUP_RUNS = 2;
/** Fast kernels are repeated until one timed sample lasts at least this long. */
export const MIN_SAMPLE_MS = 5;
const MAX_BATCH = 64;

// ------------------------------------------------------------------ dataset

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SERVICES = ['auth', 'payments', 'search', 'billing', 'edge', 'ingest', 'media', 'notify'];
const REGIONS = ['us-east', 'us-west', 'eu-west', 'eu-central', 'ap-south', 'ap-northeast'];
// [status, share out of 1000]
const STATUS_WEIGHTS = [
  [200, 620], [201, 60], [204, 50], [301, 30], [400, 40], [401, 40], [403, 20],
  [404, 50], [429, 30], [500, 25], [502, 12], [503, 16], [504, 7],
];
const MESSAGES = {
  200: ['ok', 'ok', 'cache hit', 'payload ok'],
  201: ['ok', 'payload ok'],
  204: ['ok', 'cache hit'],
  301: ['ok', 'cache hit'],
  400: ['payload ok', 'tls handshake'],
  401: ['jwt expired'],
  403: ['jwt expired', 'tls handshake'],
  404: ['ok', 'cache hit'],
  429: ['rate limit exceeded'],
  500: ['db deadlock', 'db deadlock', 'upstream timeout'],
  502: ['tls handshake', 'upstream timeout'],
  503: ['upstream timeout', 'upstream timeout', 'db deadlock'],
  504: ['upstream timeout'],
};

/**
 * Builds `lineCount` newline-terminated ASCII JSONL log lines in one Uint8Array.
 * The same seed always produces the same bytes.
 */
export function generateLogDataset(lineCount = 100_000, seed = DEFAULT_SEED) {
  const random = mulberry32(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const statusTable = STATUS_WEIGHTS.flatMap(([status, weight]) => Array(weight).fill(status));
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(lineCount * 192);
  const sampleLines = [];
  let offset = 0;
  let ts = 1735171200000;

  for (let i = 0; i < lineCount; i++) {
    ts += 1 + Math.floor(random() * 20);
    const svc = pick(SERVICES);
    const status = pick(statusTable);
    const lvl = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : random() < 0.2 ? 'DEBUG' : 'INFO';
    // Long tail: most requests are quick, a few take seconds.
    const u = random();
    let ms = 1 + Math.floor(u * u * u * u * 2000);
    if (status >= 502) ms += Math.floor(random() * 500);
    const bytes = 64 + Math.floor(random() * random() * 65536);
    const line =
      `{"ts":${ts},"svc":"${svc}","lvl":"${lvl}","status":${status},"ms":${ms},` +
      `"bytes":${bytes},"region":"${pick(REGIONS)}","msg":"${pick(MESSAGES[status])}"}`;
    if (i < 3) sampleLines.push(line);
    offset += encoder.encodeInto(line, buffer.subarray(offset)).written;
    buffer[offset++] = 0x0a;
  }

  const bytes = buffer.slice(0, offset);
  return { bytes, lineCount, byteLength: bytes.byteLength, sampleLines };
}

// ------------------------------------------------------------------ pure-JS kernels
// Same input and output as the WASM side: raw bytes in, one u32 out. No JSON.parse, no
// strings. Blood searches with its standard library (std.bytes.find), so the JavaScript
// gets the usual search speed-ups too instead of a byte-by-byte handicap.

const ascii = (text) => Uint8Array.from(text, (ch) => ch.charCodeAt(0));

/** A JSON key plus its Boyer-Moore-Horspool skip table. */
function compileKey(text) {
  const key = ascii(text);
  const skip = new Uint8Array(256).fill(key.length);
  for (let i = 0; i < key.length - 1; i++) skip[key[i]] = key.length - 1 - i;
  return { key, skip };
}

const STATUS_KEY = compileKey('"status":');
const MS_KEY = compileKey('"ms":');

/** Integer after the first `key` inside [start, end), or -1 if there is none. */
function readField(bytes, start, end, { key, skip }) {
  const tail = key.length - 1;
  for (let i = start + tail; i < end; i += skip[bytes[i]]) {
    if (bytes[i] !== key[tail]) continue;
    let j = tail - 1;
    while (j >= 0 && bytes[i - tail + j] === key[j]) j--;
    if (j >= 0) continue;
    let at = i + 1;
    while (at < end && bytes[at] === 0x20) at++;
    const digitsStart = at;
    let value = 0;
    while (at < end) {
      const digit = bytes[at] - 0x30;
      if (digit < 0 || digit > 9) break;
      value = (Math.imul(value, 10) + digit) >>> 0;
      at++;
    }
    return at === digitsStart ? -1 : value;
  }
  return -1;
}

export function jsLogFilter(bytes, minLatencyMs, minStatus) {
  const length = bytes.length;
  let count = 0;
  let start = 0;
  while (start < length) {
    let end = bytes.indexOf(0x0a, start);
    if (end === -1) end = length;
    const status = readField(bytes, start, end, STATUS_KEY);
    if (status >= 0 && status >= minStatus) {
      const ms = readField(bytes, start, end, MS_KEY);
      if (ms >= 0 && ms >= minLatencyMs) count++;
    }
    start = end + 1;
  }
  return count >>> 0;
}

export function jsNumericChecksum(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes[i], 0x01000193);
  }
  return hash >>> 0;
}

/** Index of the needle byte that looks least common near the start of `bytes`. */
function rarestOffset(bytes, needle) {
  const seen = new Uint32Array(256);
  const sample = Math.min(bytes.length, 4096);
  for (let i = 0; i < sample; i++) seen[bytes[i]]++;
  let best = 0;
  for (let i = 1; i < needle.length; i++) {
    if (seen[needle[i]] < seen[needle[best]]) best = i;
  }
  return best;
}

export function jsPatternCount(bytes, needle) {
  const size = needle.length;
  if (size === 0 || size > bytes.length) return 0;
  // Let the native indexOf jump between occurrences of one rare byte, then verify.
  const offset = rarestOffset(bytes, needle);
  const anchor = needle[offset];
  const last = bytes.length - size;
  let count = 0;
  let from = 0;
  while (from <= last) {
    const hit = bytes.indexOf(anchor, from + offset);
    if (hit === -1) break;
    const start = hit - offset;
    if (start > last) break;
    let j = 0;
    while (j < size && bytes[start + j] === needle[j]) j++;
    if (j === size) {
      count++;
      from = start + size;
    } else {
      from = start + 1;
    }
  }
  return count >>> 0;
}

// ------------------------------------------------------------------ WASM bridge

const REQUIRED_FUNCTIONS = [
  'blood_alloc', 'blood_free',
  'bench_log_filter', 'bench_numeric_checksum', 'bench_pattern_count',
];

/** Gzipped size in bytes, or null when the runtime cannot compress. */
export async function gzipByteLength(bytes, Compression = globalThis.CompressionStream) {
  if (!Compression) return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new Compression('gzip'));
    return (await new Response(stream).arrayBuffer()).byteLength;
  } catch {
    return null;
  }
}

/**
 * Loads the Blood module. Never rejects: when the binary is missing or unusable the
 * result is `{ ok: false, reason }` so the page can carry on with JavaScript only.
 */
export async function createWasmBridge({
  url = WASM_URL,
  fetchImpl = (input) => fetch(input),
  instantiate = (bytes, imports) => WebAssembly.instantiate(bytes, imports),
  now = () => performance.now(),
} = {}) {
  try {
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    const binary = await response.arrayBuffer();
    const gzipSize = await gzipByteLength(binary);
    const { instance } = await instantiate(binary, {});
    const exports = instance.exports;
    const missing = REQUIRED_FUNCTIONS.filter((name) => typeof exports[name] !== 'function');
    if (!exports.memory?.buffer) missing.unshift('memory');
    if (missing.length) throw new Error(`missing exports: ${missing.join(', ')}`);
    if (typeof exports.__wasm_call_ctors === 'function') exports.__wasm_call_ctors();
    return { ok: true, rawSize: binary.byteLength, gzipSize, ...bindExports(exports, now) };
  } catch (error) {
    return { ok: false, reason: error?.message || String(error) };
  }
}

function bindExports(exports, now) {
  let data = { ptr: 0, len: 0 };

  /** Copies `bytes` into linear memory. Empty input needs no allocation. */
  function copyIn(bytes) {
    const len = bytes.byteLength;
    if (len === 0) return { ptr: 0, len: 0 };
    const ptr = exports.blood_alloc(len, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc failed for ${len} bytes`);
    // A fresh view every time: blood_alloc may grow memory and detach older views.
    new Uint8Array(exports.memory.buffer).set(bytes, ptr);
    return { ptr, len };
  }

  function drop(block) {
    if (block.len) exports.blood_free(block.ptr, block.len);
  }

  function release() {
    const old = data;
    data = { ptr: 0, len: 0 };
    drop(old);
  }

  return {
    /** Replaces the uploaded dataset and reports how long the copy took. */
    upload(bytes) {
      release();
      const started = now();
      data = copyIn(bytes);
      return { ms: now() - started };
    },
    release,
    logFilter: (minLatencyMs, minStatus) =>
      exports.bench_log_filter(data.ptr, data.len, minLatencyMs, minStatus) >>> 0,
    numericChecksum: () => exports.bench_numeric_checksum(data.ptr, data.len) >>> 0,
    /** Copies the needle once so timed calls measure only the search. */
    prepareNeedle(needle) {
      let block = copyIn(needle);
      return {
        count: () =>
          block.len ? exports.bench_pattern_count(data.ptr, data.len, block.ptr, block.len) >>> 0 : 0,
        free() {
          drop(block);
          block = { ptr: 0, len: 0 };
        },
      };
    },
  };
}

// ------------------------------------------------------------------ timing

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function geometricMean(values) {
  if (!values.length) return null;
  return Math.exp(values.reduce((sum, v) => sum + Math.log(v), 0) / values.length);
}

/** How many times faster WASM was than JS, or null if the timer could not tell. */
export function speedupOf(wasmMs, jsMs) {
  return wasmMs > 0 && jsMs > 0 ? jsMs / wasmMs : null;
}

/** Summed medians. Once anything was compared, both sides cover only those kernels. */
export function totalTimes(results) {
  const compared = results.filter((r) => r.wasm);
  const counted = compared.length ? compared : results;
  const sum = (list, side) => (list.length ? list.reduce((total, r) => total + r[side].medianMs, 0) : null);
  return { wasm: sum(compared, 'wasm'), js: sum(counted, 'js') };
}

const defaultYield = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Times several engines doing the same job. Each gets `warmup` untimed runs, then the
 * timed samples alternate between engines so drift affects them equally.
 */
export async function measureEngines(
  engines,
  { iterations, warmup = WARMUP_RUNS, now = () => performance.now(), yieldControl = defaultYield },
) {
  const states = [];
  for (const [name, run] of Object.entries(engines)) {
    const state = { name, run, samples: [], result: undefined, stable: true, batch: 1 };
    state.call = () => {
      const value = run();
      if (state.result === undefined) state.result = value;
      else if (state.result !== value) state.stable = false;
    };
    let fastest = Infinity;
    for (let i = 0; i < warmup; i++) {
      const started = now();
      state.call();
      fastest = Math.min(fastest, now() - started);
    }
    if (fastest < MIN_SAMPLE_MS) {
      state.batch = fastest > 0 ? Math.min(MAX_BATCH, Math.ceil(MIN_SAMPLE_MS / fastest)) : MAX_BATCH;
    }
    states.push(state);
    await yieldControl();
  }

  for (let i = 0; i < iterations; i++) {
    for (const state of states) {
      const started = now();
      for (let k = 0; k < state.batch; k++) state.call();
      state.samples.push((now() - started) / state.batch);
    }
    await yieldControl();
  }

  return Object.fromEntries(
    states.map(({ name, samples, result, stable, batch }) => [
      name,
      { medianMs: median(samples), minMs: Math.min(...samples), result, stable, batch },
    ]),
  );
}

// ------------------------------------------------------------------ formatting

export const formatMs = (ms) => `${ms.toFixed(2)} ms`;
export const formatKB = (bytes) => `${(bytes / 1000).toFixed(1)} KB`;
export const formatMB = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
export const formatRows = (count) => (count >= 1000 ? `${count / 1000}k` : String(count));

export function formatSpeedup(ratio) {
  if (ratio === null) return 'n/a';
  const text = ratio.toFixed(2);
  return Number(text) > 1 ? `${text}x faster` : `${text}x`;
}

/**
 * The text behind "Copy Result for X". `kernels` holds
 * `{ label, wasmMs, jsMs, match }`; wasmMs and match are null without WASM.
 */
export function formatShareText({ lineCount, byteLength, iterations, rawSize, gzipSize, kernels }) {
  const hasWasm = kernels.some((k) => k.wasmMs !== null);
  const lines = [
    hasWasm ? 'Blood v0.0.23 WASM vs JavaScript' : 'JS-only baseline (Blood WASM did not run)',
    `${formatRows(lineCount)} JSONL log lines (${formatMB(byteLength)}), median of ${iterations}`,
  ];
  const mismatch = kernels.some((k) => k.match === false);
  const speedups = [];
  for (const { label, wasmMs, jsMs } of kernels) {
    if (mismatch) continue;
    if (wasmMs === null) {
      lines.push(hasWasm ? `${label}: Blood did not run (JS ${formatMs(jsMs)})` : `${label}: ${formatMs(jsMs)}`);
      continue;
    }
    const ratio = speedupOf(wasmMs, jsMs);
    if (ratio !== null) speedups.push(ratio);
    lines.push(`${label}: ${formatSpeedup(ratio)}`);
  }
  if (mismatch) {
    lines.push('OUTPUT MISMATCH between Blood and JS: timings are not comparable.');
  } else if (hasWasm) {
    if (speedups.length) lines.push(`Geomean: ${formatSpeedup(geometricMean(speedups))}`);
    if (rawSize !== null) {
      const gzip = gzipSize === null ? '' : ` (${formatKB(gzipSize)} gzip)`;
      const compared = kernels.filter((entry) => entry.match).length;
      const scope = compared < kernels.length ? ` on ${compared} of ${kernels.length}` : '';
      lines.push(`.wasm: ${formatKB(rawSize)}${gzip} · outputs: exact match${scope} ✅`);
    }
  }
  return lines.join('\n');
}
