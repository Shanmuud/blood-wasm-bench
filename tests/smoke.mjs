// Checks web/blood_bench.wasm against pure-JS references and hand-computed values,
// then prints its size and a WASM vs JS timing. Run with `node tests/smoke.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";

const SEED = 0x1337beef;
const DATASET_LINES = 100_000;
const BENCH_WARMUP = 3;
const BENCH_SAMPLES = 9;

const encoder = new TextEncoder();
const bytesOf = (text) => (typeof text === "string" ? encoder.encode(text) : text);

// ---------------------------------------------------------------- WASM loading

const wasmBytes = readFileSync(new URL("../web/blood_bench.wasm", import.meta.url));
const module = await WebAssembly.compile(wasmBytes);

assert.deepEqual(WebAssembly.Module.imports(module), [], "the module must need no imports");

const exportKinds = new Map(WebAssembly.Module.exports(module).map((e) => [e.name, e.kind]));
assert.equal(exportKinds.get("memory"), "memory", "memory must be exported");

const ARITY = {
  blood_alloc: 2,
  blood_free: 2,
  bench_log_filter: 4,
  bench_numeric_checksum: 2,
  bench_pattern_count: 4,
};
const { exports: wasm } = await WebAssembly.instantiate(module, {});
for (const [name, arity] of Object.entries(ARITY)) {
  assert.equal(exportKinds.get(name), "function", `${name} must be exported`);
  assert.equal(wasm[name].length, arity, `${name} parameter count`);
}
wasm.__wasm_call_ctors?.();

/** Copies `input` into WASM memory for the duration of `run(ptr, len)`. */
function withInput(input, run) {
  // The ABI passes an empty slice as (0, 0), so nothing is allocated for it.
  if (input.length === 0) return run(0, 0);
  const ptr = wasm.blood_alloc(input.length, 16) >>> 0;
  assert.notEqual(ptr, 0, `blood_alloc(${input.length}) failed`);
  assert.equal(ptr % 16, 0, "blood_alloc alignment");
  try {
    // The view is made after the allocation, which may have grown the memory.
    new Uint8Array(wasm.memory.buffer).set(input, ptr);
    return run(ptr, input.length);
  } finally {
    wasm.blood_free(ptr, input.length);
  }
}

const blood = {
  logFilter: (buf, minMs, minStatus) =>
    withInput(buf, (ptr, len) => wasm.bench_log_filter(ptr, len, minMs, minStatus) >>> 0),
  checksum: (buf) => withInput(buf, (ptr, len) => wasm.bench_numeric_checksum(ptr, len) >>> 0),
  patternCount: (buf, needle) =>
    withInput(buf, (ptr, len) =>
      withInput(needle, (needlePtr, needleLen) =>
        wasm.bench_pattern_count(ptr, len, needlePtr, needleLen) >>> 0,
      ),
    ),
};

// ---------------------------------------------------------- pure-JS reference

const STATUS_KEY = bytesOf('"status":');
const MS_KEY = bytesOf('"ms":');

function matchesAt(buf, needle, at) {
  for (let i = 0; i < needle.length; i++) {
    if (buf[at + i] !== needle[i]) return false;
  }
  return true;
}

/** The number after the first `key` in `buf[from, to)`, or -1 if there is none. */
function fieldValue(buf, from, to, key) {
  for (let i = from; i + key.length <= to; i++) {
    if (buf[i] !== key[0] || !matchesAt(buf, key, i)) continue;
    let at = i + key.length;
    while (at < to && buf[at] === 0x20) at++;
    const firstDigit = at;
    let value = 0;
    while (at < to && buf[at] >= 0x30 && buf[at] <= 0x39) {
      value = (Math.imul(value, 10) + (buf[at] - 0x30)) >>> 0;
      at++;
    }
    return at > firstDigit ? value : -1;
  }
  return -1;
}

const js = {
  logFilter(buf, minMs, minStatus) {
    let count = 0;
    for (let start = 0; start < buf.length; ) {
      let end = buf.indexOf(0x0a, start);
      if (end === -1) end = buf.length;
      const status = fieldValue(buf, start, end, STATUS_KEY);
      if (status >= 0 && status >= minStatus) {
        const ms = fieldValue(buf, start, end, MS_KEY);
        if (ms >= 0 && ms >= minMs) count++;
      }
      start = end + 1;
    }
    return count;
  },
  checksum(buf) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < buf.length; i++) hash = Math.imul(hash ^ buf[i], 0x01000193);
    return hash >>> 0;
  },
  patternCount(buf, needle) {
    if (needle.length === 0 || needle.length > buf.length) return 0;
    let count = 0;
    let at = buf.indexOf(needle[0]);
    while (at !== -1 && at + needle.length <= buf.length) {
      if (matchesAt(buf, needle, at)) {
        count++;
        at = buf.indexOf(needle[0], at + needle.length);
      } else {
        at = buf.indexOf(needle[0], at + 1);
      }
    }
    return count;
  },
};

// ------------------------------------------------------- hand-computed cases

function check(label, run, expected) {
  assert.equal(run(blood), expected, `WASM: ${label}`);
  assert.equal(run(js), expected, `JS reference: ${label}`);
}

// [input, minMs, minStatus, expected]
const LOG_CASES = {
  "empty buffer": ["", 0, 0, 0],
  "only newlines": ["\n\n\n", 0, 0, 0],
  "match with trailing newline": ['{"status":500,"ms":900}\n', 500, 500, 1],
  "no trailing newline": ['{"status":500,"ms":1}\n{"status":500,"ms":2}', 0, 500, 2],
  "inclusive thresholds": ['{"status":500,"ms":250}', 250, 500, 1],
  "status too low": ['{"status":499,"ms":900}', 250, 500, 0],
  "latency too low": ['{"status":500,"ms":249}', 250, 500, 0],
  "missing status": ['{"ms":90}', 0, 0, 0],
  "missing ms": ['{"status":200}', 0, 0, 0],
  "quoted number": ['{"status":"200","ms":5}', 0, 0, 0],
  "negative number": ['{"status":200,"ms":-5}', 0, 0, 0],
  "spaces after key": ['{"status":  500,"ms": 9}', 9, 500, 1],
  "tab after key": ['{"status":\t500,"ms":9}', 0, 0, 0],
  "digits then letters": ['{"status":50x,"ms":7}', 7, 50, 1],
  "first occurrence has no digits": ['{"ms":null,"ms":9,"status":200}', 0, 0, 0],
  "fields split across lines": ['{"status":500}\n{"ms":900}\n', 0, 0, 0],
  "value on the next line": ['"ms":1,"status":\n500\n', 0, 0, 0],
  "key cut at end of buffer": ['{"status":200,"ms"', 0, 0, 0],
  "oversized number wraps": ['{"status":4294967301,"ms":1}', 0, 5, 1],
  "oversized number wraps below": ['{"status":4294967301,"ms":1}', 0, 6, 0],
  "u32 max thresholds": ['{"status":4294967295,"ms":4294967295}', 0xffffffff, 0xffffffff, 1],
  "CRLF line endings": ['{"status":200,"ms":5}\r\n{"status":200,"ms":5}\r\n', 5, 200, 2],
};
for (const [label, [input, minMs, minStatus, expected]] of Object.entries(LOG_CASES)) {
  check(label, (k) => k.logFilter(bytesOf(input), minMs, minStatus), expected);
}

const CHECKSUM_CASES = [
  ["", 0x811c9dc5],
  ["a", 0xe40c292c],
  ["foobar", 0xbf9cf968],
];
for (const [input, expected] of CHECKSUM_CASES) {
  check(`checksum of ${JSON.stringify(input)}`, (k) => k.checksum(bytesOf(input)), expected);
}

// [input, needle, expected]
const PATTERN_CASES = [
  ["aaaa", "aa", 2],
  ["aaaaa", "aa", 2],
  ["abc", "", 0],
  ["", "a", 0],
  ["", "", 0],
  ["ab", "abc", 0],
  ["abc", "abc", 1],
  ["banana", "a", 3],
  ["banana", "ana", 1],
  ["abcab", "abc", 1],
  ["error ok error", "error", 2],
  ["a\nb\nc", "\n", 2],
  ["é é", "é", 2],
];
for (const [input, needle, expected] of PATTERN_CASES) {
  check(
    `count ${JSON.stringify(needle)} in ${JSON.stringify(input)}`,
    (k) => k.patternCount(bytesOf(input), bytesOf(needle)),
    expected,
  );
}

// ------------------------------------------------------------- random parity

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

/** A fresh seeded stream, so one section's draws cannot shift another's. */
function generator(seed) {
  const random = mulberry32(seed);
  const below = (n) => Math.floor(random() * n);
  const pick = (items) => items[below(items.length)];
  return { random, below, pick };
}

const fuzz = generator(SEED);

const FRAGMENTS = ['"status":', '"ms":', '"', ":", " ", "\n", "0", "5", "9", "a", "{", "}", "-"];
const NEEDLES = ["a", "aa", "9", '"', '"ms":', "\n", "}{", "status"];
for (let round = 0; round < 3000; round++) {
  const text = Array.from({ length: fuzz.below(60) }, () => fuzz.pick(FRAGMENTS)).join("");
  const buf = bytesOf(text);
  const needle = bytesOf(fuzz.pick(NEEDLES));
  const minMs = fuzz.below(60);
  const minStatus = fuzz.below(60);
  const where = `round ${round}: ${JSON.stringify(text)}`;
  assert.equal(blood.logFilter(buf, minMs, minStatus), js.logFilter(buf, minMs, minStatus), where);
  assert.equal(blood.checksum(buf), js.checksum(buf), where);
  assert.equal(blood.patternCount(buf, needle), js.patternCount(buf, needle), where);
}

// ------------------------------------------------------------ 100k-line JSONL

function makeDataset(lines) {
  const { random, below, pick } = generator(SEED);
  const levels = ["debug", "info", "info", "info", "warn", "error"];
  const services = ["auth", "billing", "catalog", "gateway", "search"];
  const paths = ["/api/v1/users", "/api/v1/orders", "/healthz", "/api/v1/search?q=shoes"];
  const statuses = [200, 200, 200, 201, 204, 301, 400, 401, 404, 429, 500, 502, 503];
  const rows = [];
  for (let i = 0; i < lines; i++) {
    const status = pick(statuses);
    const ms = random() < 0.9 ? below(300) : 300 + below(4700);
    const head = `{"ts":${1735000000 + i},"level":"${pick(levels)}","service":"${pick(services)}"`;
    const path = `"path":"${pick(paths)}","req":"${below(0x7fffffff).toString(16)}"`;
    const roll = random();
    if (roll < 0.005) rows.push(`${head},${path}}`);
    else if (roll < 0.01) rows.push(`${head},"status":"${status}","ms":null,${path}}`);
    else if (roll < 0.015) rows.push("");
    else rows.push(`${head},"status":${status},"ms":${ms},${path}}`);
  }
  // No trailing newline, so the last line exercises the end-of-buffer path.
  rows[rows.length - 1] = '{"ts":0,"level":"error","status":503,"ms":4999}';
  return bytesOf(rows.join("\n"));
}

const dataset = makeDataset(DATASET_LINES);
assert.equal(dataset.reduce((n, byte) => n + (byte === 0x0a), 0), DATASET_LINES - 1);

for (const [minMs, minStatus] of [[0, 0], [250, 400], [1000, 500], [4999, 503], [5001, 0]]) {
  assert.equal(
    blood.logFilter(dataset, minMs, minStatus),
    js.logFilter(dataset, minMs, minStatus),
    `dataset log filter ms>=${minMs} status>=${minStatus}`,
  );
}
assert.equal(blood.checksum(dataset), js.checksum(dataset), "dataset checksum");
for (const needle of ["error", '"level":"error"', '"status":500', "a", "00", "not-present"]) {
  assert.equal(
    blood.patternCount(dataset, bytesOf(needle)),
    js.patternCount(dataset, bytesOf(needle)),
    `dataset pattern count ${needle}`,
  );
}

// blood_free must release memory, or repeated runs in one page would keep growing it.
const sizeBefore = wasm.memory.buffer.byteLength;
for (let i = 0; i < 100; i++) blood.checksum(dataset);
assert.equal(wasm.memory.buffer.byteLength, sizeBefore, "memory grew across alloc/free cycles");

// ------------------------------------------------------------- size and timing

function median(run) {
  for (let i = 0; i < BENCH_WARMUP; i++) run();
  const times = [];
  for (let i = 0; i < BENCH_SAMPLES; i++) {
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[BENCH_SAMPLES >> 1];
}

console.log(`[smoke] wasm size: ${wasmBytes.length} bytes raw, ` +
  `${gzipSync(wasmBytes, { level: 9 }).length} bytes gzipped (level 9)`);
console.log(`[smoke] dataset: ${DATASET_LINES} lines, ${dataset.length} bytes; ` +
  `median of ${BENCH_SAMPLES} runs, input already in WASM memory`);

// The input is copied once, so the timings cover the kernels and not the copy.
const needle = bytesOf('"level":"error"');
withInput(dataset, (ptr, len) => {
  withInput(needle, (needlePtr, needleLen) => {
    const kernels = [
      ["log filter", () => wasm.bench_log_filter(ptr, len, 250, 400), () => js.logFilter(dataset, 250, 400)],
      ["FNV-1a", () => wasm.bench_numeric_checksum(ptr, len), () => js.checksum(dataset)],
      ["pattern count", () => wasm.bench_pattern_count(ptr, len, needlePtr, needleLen), () => js.patternCount(dataset, needle)],
    ];
    for (const [label, runWasm, runJs] of kernels) {
      const wasmMs = median(runWasm);
      const jsMs = median(runJs);
      console.log(`[smoke] ${label.padEnd(14)} Blood WASM ${wasmMs.toFixed(2)} ms   ` +
        `JS ${jsMs.toFixed(2)} ms   speedup ${(jsMs / wasmMs).toFixed(2)}x`);
    }
  });
});
console.log(`[smoke] copy input into WASM memory: ${median(() => withInput(dataset, () => 0)).toFixed(2)} ms`);
console.log("[smoke] PASS");
