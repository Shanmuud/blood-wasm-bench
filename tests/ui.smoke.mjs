// Zero-dependency smoke tests for the browser benchmark UI (web/).
// Run with: node tests/ui.smoke.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
  DEFAULT_SEED,
  createWasmBridge,
  formatShareText,
  formatSpeedup,
  generateLogDataset,
  geometricMean,
  gzipByteLength,
  jsLogFilter,
  jsNumericChecksum,
  jsPatternCount,
  measureEngines,
  median,
  speedupOf,
  totalTimes,
} from '../web/bench-kernels.js';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);
const webUrl = (name) => new URL(`../web/${name}`, import.meta.url);
const readWeb = (name) => readFileSync(webUrl(name), 'utf8');

// ---------------------------------------------------------------- dataset

test('dataset: same seed gives identical bytes', () => {
  const a = generateLogDataset(1000);
  const b = generateLogDataset(1000, DEFAULT_SEED);
  assert.equal(DEFAULT_SEED, 322420463);
  assert.equal(a.lineCount, 1000);
  assert.equal(a.byteLength, a.bytes.byteLength);
  assert.deepEqual(a.bytes, b.bytes);
});

test('dataset: a different seed gives different bytes', () => {
  assert.notDeepEqual(generateLogDataset(100, 1).bytes, generateLogDataset(100, 2).bytes);
});

test('dataset: every line is valid ASCII JSON with the documented fields', () => {
  const { bytes, sampleLines } = generateLogDataset(1000);
  assert.ok(bytes.every((b) => b < 0x80));
  assert.equal(bytes[bytes.length - 1], 0x0a);
  const lines = dec(bytes).split('\n').slice(0, -1);
  assert.equal(lines.length, 1000);
  assert.deepEqual(sampleLines, lines.slice(0, 3));

  const services = ['auth', 'payments', 'search', 'billing', 'edge', 'ingest', 'media', 'notify'];
  const levels = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
  const statuses = [200, 201, 204, 301, 400, 401, 403, 404, 429, 500, 502, 503, 504];
  const messages = [
    'ok', 'cache hit', 'upstream timeout', 'rate limit exceeded',
    'db deadlock', 'jwt expired', 'tls handshake', 'payload ok',
  ];
  const seen = { svc: new Set(), lvl: new Set(), status: new Set(), msg: new Set() };
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.deepEqual(Object.keys(row), ['ts', 'svc', 'lvl', 'status', 'ms', 'bytes', 'region', 'msg']);
    assert.ok(services.includes(row.svc), row.svc);
    assert.ok(levels.includes(row.lvl), row.lvl);
    assert.ok(statuses.includes(row.status), String(row.status));
    assert.ok(messages.includes(row.msg), row.msg);
    assert.ok(Number.isInteger(row.ms) && row.ms >= 1 && row.ms <= 2500, String(row.ms));
    for (const key of Object.keys(seen)) seen[key].add(row[key]);
  }
  assert.equal(seen.svc.size, services.length);
  assert.equal(seen.lvl.size, levels.length);
  assert.equal(seen.msg.size, messages.length);
});

// ---------------------------------------------------------------- log filter

const filter = (text, ms = 0, status = 0) => jsLogFilter(enc(text), ms, status);

test('log filter: empty buffer and empty lines count nothing', () => {
  assert.equal(filter(''), 0);
  assert.equal(filter('\n\n\n'), 0);
});

test('log filter: counts the final line without a trailing newline', () => {
  assert.equal(filter('{"status":500,"ms":10}\n{"status":500,"ms":10}'), 2);
});

test('log filter: thresholds are inclusive and both must hold', () => {
  const line = '{"status":500,"ms":200}\n';
  assert.equal(filter(line, 200, 500), 1);
  assert.equal(filter(line, 201, 500), 0);
  assert.equal(filter(line, 200, 501), 0);
});

test('log filter: a line missing either field never counts', () => {
  assert.equal(filter('{"ms":10}\n'), 0);
  assert.equal(filter('{"status":200}\n'), 0);
});

test('log filter: a key search never crosses into the next line', () => {
  assert.equal(filter('{"status":200}\n{"ms":10}\n'), 0);
  assert.equal(filter('{"status":\n200,"ms":10}\n'), 0);
});

test('log filter: skips ASCII spaces after the colon', () => {
  assert.equal(filter('{"status":   503,"ms":  900}\n', 900, 503), 1);
});

test('log filter: requires at least one digit after the first key occurrence', () => {
  assert.equal(filter('{"status":"500","ms":10}\n'), 0);
  assert.equal(filter('{"status":500,"ms":}\n'), 0);
  assert.equal(filter('{"status":x,"status":500,"ms":10}\n'), 0);
});

test('log filter: wraps 10+-digit values modulo 2^32 to match Blood u32 ABI', () => {
  const line = enc('{"status":4294967301,"ms":1}\n');
  assert.equal(jsLogFilter(line, 0, 5), 1);
  assert.equal(jsLogFilter(line, 0, 6), 0);
});

test('log filter: field order does not matter', () => {
  assert.equal(filter('{"ms":300,"status":502}\n', 200, 500), 1);
});

// ---------------------------------------------------------------- checksum

test('checksum: FNV-1a known vectors', () => {
  assert.equal(jsNumericChecksum(enc('')), 2166136261);
  assert.equal(jsNumericChecksum(enc('foobar')), 3214735720);
});

// ---------------------------------------------------------------- pattern count

test('pattern count: matches do not overlap', () => {
  assert.equal(jsPatternCount(enc('aaaa'), enc('aa')), 2);
  assert.equal(jsPatternCount(enc('aaaaa'), enc('aa')), 2);
});

test('pattern count: empty or oversized needle counts nothing', () => {
  assert.equal(jsPatternCount(enc('abc'), enc('')), 0);
  assert.equal(jsPatternCount(enc('abc'), enc('abcd')), 0);
  assert.equal(jsPatternCount(enc(''), enc('a')), 0);
});

test('pattern count: finds a match at the very end', () => {
  assert.equal(jsPatternCount(enc('xxabc'), enc('abc')), 1);
});

// ---------------------------------------------------------------- 100k cross-check

test('100k rows: byte scanners agree with slow JSON.parse / indexOf references', () => {
  const { bytes } = generateLogDataset(100_000);
  const text = dec(bytes);
  const rows = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  for (const [ms, status] of [[0, 0], [200, 500], [1500, 503], [50, 400]]) {
    const expected = rows.filter((r) => r.status >= status && r.ms >= ms).length;
    assert.equal(jsLogFilter(bytes, ms, status), expected, `ms>=${ms} status>=${status}`);
  }
  for (const needle of ['upstream timeout', 'db deadlock', '"svc":"payments"', 'ERROR']) {
    let expected = 0;
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
      expected += 1;
    }
    assert.ok(expected > 0, needle);
    assert.equal(jsPatternCount(bytes, enc(needle)), expected, needle);
  }
});

test('checksum: agrees with a BigInt FNV-1a reference on generated data', () => {
  const { bytes } = generateLogDataset(500);
  let hash = 0x811c9dc5n;
  for (const byte of bytes) hash = ((hash ^ BigInt(byte)) * 0x01000193n) & 0xffffffffn;
  assert.equal(jsNumericChecksum(bytes), Number(hash));
});

// The kernels skip ahead for speed, so compare them with byte-by-byte references
// on small random inputs where near-misses and overlaps are common.
function fuzzer(seed) {
  let state = seed;
  const next = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
  return { next, text: (alphabet, length) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join('') };
}

test('pattern count: agrees with a naive reference on random inputs', () => {
  const { next, text } = fuzzer(7);
  for (let run = 0; run < 4000; run++) {
    const hay = text('aab"c', next(60));
    const needle = text('aab"c', 1 + next(5));
    let expected = 0;
    for (let i = 0; i + needle.length <= hay.length; ) {
      if (hay.startsWith(needle, i)) { expected += 1; i += needle.length; } else i += 1;
    }
    assert.equal(jsPatternCount(enc(hay), enc(needle)), expected, JSON.stringify({ hay, needle }));
  }
});

test('log filter: agrees with a string reference on random inputs', () => {
  const { next, text } = fuzzer(11);
  const pieces = ['"status":7', '"ms": 9', '"status":', '"ms":', '"status"', 'ms":', '":', ' ', '5', '0', '9', ',', '"', 's', '\n'];
  const value = (line, key) => {
    const at = line.indexOf(key);
    const found = at === -1 ? null : /^ *([0-9]+)/.exec(line.slice(at + key.length));
    return found ? Number(found[1]) : -1;
  };
  let matched = 0;
  for (let run = 0; run < 4000; run++) {
    const input = Array.from({ length: next(30) }, () => text(pieces, 1)).join('');
    const expected = input
      .split('\n')
      .filter((line) => value(line, '"status":') >= 5 && value(line, '"ms":') >= 5).length;
    matched += expected;
    assert.equal(jsLogFilter(enc(input), 5, 5), expected, JSON.stringify(input));
  }
  assert.ok(matched > 50, `fuzz inputs rarely match (${matched})`);
});

// ---------------------------------------------------------------- WASM bridge

/** A fake module whose allocator grows memory, detaching every older view. */
function mockWasm({ failAlloc = false } = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const log = { ctors: 0, allocs: [], frees: [], instantiations: [] };
  let next = 16;
  const view = (ptr, len) => new Uint8Array(memory.buffer, ptr, len);
  const exports = {
    memory,
    __wasm_call_ctors: () => { log.ctors += 1; },
    blood_alloc: (len, align) => {
      if (failAlloc) return 0;
      const ptr = next;
      next += Math.ceil(len / align) * align;
      memory.grow(Math.ceil(len / 65536) + 1);
      log.allocs.push({ ptr, len, align });
      return ptr;
    },
    blood_free: (ptr, len) => { log.frees.push({ ptr, len }); },
    // `| 0` mimics the signed i32 that real WASM hands back to JavaScript.
    bench_log_filter: (p, n, ms, status) => jsLogFilter(view(p, n), ms, status) | 0,
    bench_numeric_checksum: (p, n) => jsNumericChecksum(view(p, n)) | 0,
    bench_pattern_count: (p, n, q, m) => jsPatternCount(view(p, n), view(q, m)) | 0,
  };
  const instantiate = async (bytes, imports) => {
    log.instantiations.push({ byteLength: bytes.byteLength, imports });
    return { instance: { exports } };
  };
  return { exports, instantiate, log };
}

const okFetch = (body) => async () => new Response(body, { status: 200 });

test('bridge: loads, measures sizes and calls __wasm_call_ctors once', async () => {
  const mock = mockWasm();
  const urls = [];
  const body = enc('pretend wasm '.repeat(100));
  const bridge = await createWasmBridge({
    fetchImpl: async (url) => { urls.push(url); return new Response(body); },
    instantiate: mock.instantiate,
  });
  assert.equal(bridge.ok, true);
  assert.deepEqual(urls, ['./blood_bench.wasm']);
  assert.equal(bridge.rawSize, body.byteLength);
  assert.ok(bridge.gzipSize > 0 && bridge.gzipSize < bridge.rawSize);
  assert.equal(mock.log.ctors, 1);
  assert.deepEqual(mock.log.instantiations, [{ byteLength: body.byteLength, imports: {} }]);
});

test('bridge: refreshes views after memory.grow and returns unsigned results', async () => {
  const mock = mockWasm();
  const bridge = await createWasmBridge({ fetchImpl: okFetch('x'), instantiate: mock.instantiate });
  const before = mock.exports.memory.buffer;

  const upload = bridge.upload(enc('foobar'));
  assert.notEqual(mock.exports.memory.buffer, before, 'mock must grow memory');
  assert.ok(upload.ms >= 0);
  assert.equal(bridge.numericChecksum(), 3214735720);

  // The needle allocation grows memory again.
  const needle = bridge.prepareNeedle(enc('o'));
  assert.equal(needle.count(), 2);
  assert.deepEqual(mock.log.allocs.map((a) => [a.len, a.align]), [[6, 16], [1, 16]]);
});

test('bridge: runs the log filter on the uploaded buffer', async () => {
  const mock = mockWasm();
  const bridge = await createWasmBridge({ fetchImpl: okFetch('x'), instantiate: mock.instantiate });
  const { bytes } = generateLogDataset(1000);
  bridge.upload(bytes);
  assert.equal(bridge.logFilter(200, 500), jsLogFilter(bytes, 200, 500));
});

test('bridge: frees the needle, the replaced dataset and the last dataset', async () => {
  const mock = mockWasm();
  const bridge = await createWasmBridge({ fetchImpl: okFetch('x'), instantiate: mock.instantiate });
  bridge.upload(enc('first'));
  const needle = bridge.prepareNeedle(enc('st'));
  needle.free();
  needle.free();
  bridge.upload(enc('second!'));
  bridge.release();
  bridge.release();
  const [first, needleAlloc, second] = mock.log.allocs;
  assert.deepEqual(mock.log.frees, [needleAlloc, first, second].map(({ ptr, len }) => ({ ptr, len })));
});

test('bridge: an empty needle never allocates', async () => {
  const mock = mockWasm();
  const bridge = await createWasmBridge({ fetchImpl: okFetch('x'), instantiate: mock.instantiate });
  bridge.upload(enc('abc'));
  const needle = bridge.prepareNeedle(enc(''));
  assert.equal(needle.count(), 0);
  needle.free();
  assert.equal(mock.log.allocs.length, 1);
  assert.equal(mock.log.frees.length, 0);
});

test('bridge: a failed allocation throws instead of writing to address 0', async () => {
  const mock = mockWasm({ failAlloc: true });
  const bridge = await createWasmBridge({ fetchImpl: okFetch('x'), instantiate: mock.instantiate });
  assert.throws(() => bridge.upload(enc('abc')), /blood_alloc failed/);
});

test('bridge: falls back when fetch rejects', async () => {
  const bridge = await createWasmBridge({ fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.equal(bridge.ok, false);
  assert.match(bridge.reason, /offline/);
});

test('bridge: falls back on HTTP 404', async () => {
  const bridge = await createWasmBridge({ fetchImpl: async () => new Response('nope', { status: 404 }) });
  assert.equal(bridge.ok, false);
  assert.match(bridge.reason, /404/);
});

test('bridge: falls back when the server returns HTML instead of WASM', async () => {
  const bridge = await createWasmBridge({ fetchImpl: okFetch('<!doctype html>') });
  assert.equal(bridge.ok, false);
  assert.ok(bridge.reason);
});

test('bridge: falls back when required exports are missing', async () => {
  const emptyModule = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const bridge = await createWasmBridge({ fetchImpl: okFetch(emptyModule) });
  assert.equal(bridge.ok, false);
  assert.match(bridge.reason, /blood_alloc/);
});

test('gzip size: matches real gzip closely and is null without CompressionStream', async () => {
  const bytes = generateLogDataset(200).bytes;
  const size = await gzipByteLength(bytes);
  assert.equal(gunzipSync(gzipSync(bytes)).length, bytes.length);
  assert.ok(Math.abs(size - gzipSync(bytes).length) / size < 0.1, String(size));
  assert.equal(await gzipByteLength(bytes, null), null);
});

// ---------------------------------------------------------------- measurement

test('measure: 2 warmups, then N alternating timed samples per engine', async () => {
  let clock = 0;
  const calls = [];
  const engine = (name, cost) => () => { calls.push(name); clock += cost; return 7; };
  const out = await measureEngines(
    { wasm: engine('w', 10), js: engine('j', 30) },
    { iterations: 3, now: () => clock, yieldControl: async () => {} },
  );
  assert.equal(calls.join(''), 'wwjj' + 'wj'.repeat(3));
  assert.equal(out.wasm.medianMs, 10);
  assert.equal(out.js.medianMs, 30);
  assert.equal(out.js.minMs, 30);
  assert.equal(out.wasm.result, 7);
  assert.equal(out.wasm.stable, true);
});

test('measure: repeats fast kernels so a sample spans enough timer ticks', async () => {
  let clock = 0;
  let calls = 0;
  const out = await measureEngines(
    { js: () => { calls += 1; clock += 0.5; return 1; } },
    { iterations: 2, now: () => clock, yieldControl: async () => {} },
  );
  assert.equal(out.js.batch, 10);
  assert.equal(calls, 2 + 2 * 10);
  assert.equal(out.js.medianMs, 0.5);
});

test('measure: flags an engine whose result changes between runs', async () => {
  let n = 0;
  const out = await measureEngines(
    { js: () => n++ },
    { iterations: 2, now: () => n * 10, yieldControl: async () => {} },
  );
  assert.equal(out.js.stable, false);
});

test('stats: median, geometric mean, speedup', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.ok(Math.abs(geometricMean([2, 8]) - 4) < 1e-9);
  assert.equal(geometricMean([]), null);
  assert.equal(speedupOf(2, 6), 3);
  assert.equal(speedupOf(0, 6), null);
  assert.equal(speedupOf(2, 0), null);
  assert.equal(formatSpeedup(3.4), '3.40x faster');
  assert.equal(formatSpeedup(0.95), '0.95x');
  assert.equal(formatSpeedup(null), 'n/a');
});

const shareBase = {
  lineCount: 100_000,
  byteLength: 13_100_000,
  iterations: 10,
  rawSize: 4812,
  gzipSize: 2100,
  kernels: [
    { label: 'Log filter', wasmMs: 5, jsMs: 10, match: true },
    { label: 'FNV-1a', wasmMs: 10, jsMs: 5, match: true },
  ],
};

test('share text: reports each speedup, the geomean, sizes and parity', () => {
  const text = formatShareText(shareBase);
  assert.match(text, /Log filter: 2\.00x faster/);
  assert.match(text, /FNV-1a: 0\.50x/);
  assert.match(text, /Geomean: 1\.00x/);
  assert.match(text, /4\.8 KB \(2\.1 KB gzip\)/);
  assert.match(text, /exact match/);
});

test('share text: never claims a speedup when outputs diverge', () => {
  const kernels = [{ label: 'Log filter', wasmMs: 1, jsMs: 10, match: false }];
  const text = formatShareText({ ...shareBase, kernels });
  assert.match(text, /MISMATCH/);
  assert.doesNotMatch(text, /faster|Geomean/);
});

test('share text: says JS-only when WASM did not load', () => {
  const kernels = [{ label: 'Log filter', wasmMs: null, jsMs: 10, match: null }];
  const text = formatShareText({ ...shareBase, rawSize: null, gzipSize: null, kernels });
  assert.match(text, /JS-only/);
  assert.match(text, /Log filter: 10\.00 ms/);
  assert.doesNotMatch(text, /faster|Geomean|exact match/);
});

test('share text: a kernel Blood failed on is not presented as compared', () => {
  const kernels = [
    { label: 'Log filter', wasmMs: 5, jsMs: 10, match: true },
    { label: 'FNV-1a', wasmMs: null, jsMs: 15, match: null },
  ];
  const text = formatShareText({ ...shareBase, kernels });
  assert.match(text, /FNV-1a: Blood did not run \(JS 15\.00 ms\)/);
  assert.match(text, /exact match on 1 of 2/);
});

test('totals: both sides add up the same kernels', () => {
  const both = { wasm: { medianMs: 5 }, js: { medianMs: 10 } };
  const jsOnly = { js: { medianMs: 15 } };
  assert.deepEqual(totalTimes([both, jsOnly]), { wasm: 5, js: 10 });
  assert.deepEqual(totalTimes([jsOnly, jsOnly]), { wasm: null, js: 30 });
  assert.deepEqual(totalTimes([]), { wasm: null, js: null });
});

// ---------------------------------------------------------------- static site integrity

test('site: files exist and JavaScript parses', () => {
  for (const name of ['index.html', 'styles.css', 'app.js', 'bench-kernels.js']) {
    assert.ok(existsSync(webUrl(name)), name);
  }
  // Via stdin: `node --check file.js` silently accepts broken ESM without a package.json.
  for (const name of ['app.js', 'bench-kernels.js']) {
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input: readWeb(name),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
});

test('site: HTML wires up the module, stylesheet and WASM path without external assets', () => {
  const html = readWeb('index.html');
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css"/);
  assert.doesNotMatch(html, /(src|href)="https?:\/\/[^"]+\.(js|css|woff2?)"/);
  assert.match(readWeb('bench-kernels.js'), /'\.\/blood_bench\.wasm'/);
});

test('site: every DOM id and card role used by app.js exists in index.html', () => {
  const html = readWeb('index.html');
  const app = readWeb('app.js');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'duplicate ids');

  const usedIds = [...app.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(usedIds.length > 10);
  for (const id of usedIds) assert.ok(ids.includes(id), `missing #${id}`);

  // role(card, 'name') and role(card, `name-${side}`), the latter for both engines.
  const roles = new Set(
    [...app.matchAll(/\brole\([^,()]+, ['`]([^'`]+)['`]\)/g)].flatMap(([, name]) =>
      name.includes('${side}') ? ['wasm', 'js'].map((side) => name.replace('${side}', side)) : [name],
    ),
  );
  assert.ok(roles.size >= 12, [...roles].join(', '));
  for (const name of roles) {
    const count = html.split(`data-role="${name}"`).length - 1;
    assert.equal(count, 3, `data-role="${name}" should appear once per kernel card`);
  }
});

test('site: form controls have labels', () => {
  const html = readWeb('index.html');
  for (const [, id] of html.matchAll(/<(?:input|select|textarea)[^>]*\sid="([^"]+)"/g)) {
    assert.ok(
      html.includes(`for="${id}"`) || new RegExp(`id="${id}"[^>]*aria-label=`).test(html),
      `#${id} has no label`,
    );
  }
});

test('site: text colour tokens meet WCAG AA on every surface', () => {
  const css = readWeb('styles.css');
  const tokens = Object.fromEntries(
    [...css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map((m) => [m[1], m[2]]),
  );
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const check = (fg, bg) => {
    assert.ok(tokens[fg] && tokens[bg], `missing token ${fg} or ${bg}`);
    const value = ratio(tokens[fg], tokens[bg]);
    assert.ok(value >= 4.5, `--${fg} on --${bg} is ${value.toFixed(2)}:1`);
  };
  for (const bg of ['bg', 'surface', 'surface-2']) {
    for (const fg of ['text', 'muted', 'blood', 'js', 'good', 'bad']) check(fg, bg);
  }
  check('on-cta', 'cta');
});
