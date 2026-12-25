// DOM wiring only. The measured work lives in bench-kernels.js.
import {
  createWasmBridge,
  formatKB,
  formatMB,
  formatMs,
  formatRows,
  formatShareText,
  formatSpeedup,
  generateLogDataset,
  geometricMean,
  jsLogFilter,
  jsNumericChecksum,
  jsPatternCount,
  measureEngines,
  speedupOf,
  totalTimes,
} from './bench-kernels.js';

const $ = (id) => document.getElementById(id);
const role = (card, name) => card.querySelector(`[data-role="${name}"]`);
const setText = (element, text) => { element.textContent = text; };
const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 30));

const controls = {
  rows: $('rows'),
  iterations: $('iterations'),
  latency: $('latency'),
  status: $('status'),
  pattern: $('pattern'),
};

const settings = () => ({
  latency: Number(controls.latency.value),
  status: Number(controls.status.value),
  needle: new TextEncoder().encode(controls.pattern.value),
});

const KERNELS = [
  {
    key: 'filter',
    label: 'Log filter',
    card: $('card-filter'),
    caption: ({ latency, status }) => `ms ≥ ${latency} and status ≥ ${status}`,
    js: (bytes, { latency, status }) => () => jsLogFilter(bytes, latency, status),
    wasm: (bridge, { latency, status }) => ({ run: () => bridge.logFilter(latency, status) }),
    show: (value) => value.toLocaleString('en-US'),
  },
  {
    key: 'checksum',
    label: 'FNV-1a',
    card: $('card-checksum'),
    caption: () => '32-bit hash over every byte',
    js: (bytes) => () => jsNumericChecksum(bytes),
    wasm: (bridge) => ({ run: () => bridge.numericChecksum() }),
    show: (value) => `0x${value.toString(16).padStart(8, '0')}`,
  },
  {
    key: 'pattern',
    label: 'Pattern count',
    card: $('card-pattern'),
    caption: () => `matches of “${controls.pattern.value}”`,
    js: (bytes, { needle }) => () => jsPatternCount(bytes, needle),
    wasm: (bridge, { needle }) => {
      const prepared = bridge.prepareNeedle(needle);
      return { run: prepared.count, cleanup: prepared.free };
    },
    show: (value) => value.toLocaleString('en-US'),
  },
];

const results = new Map();
let bridge = { ok: false, reason: 'still loading' };
let dataset = null;
let uploadMs = null;
let uploadError = null;
let busy = true;

// ------------------------------------------------------------------ state

function setBusy(value) {
  busy = value;
  for (const element of document.querySelectorAll('.controls input, .controls select, .controls button, [data-role="rerun"]')) {
    element.disabled = value;
  }
  $('copy').disabled = value || results.size === 0;
}

/** Generates the dataset for the selected row count and copies it into WASM memory. */
async function ensureDataset() {
  const lineCount = Number(controls.rows.value);
  if (dataset?.lineCount === lineCount) return;
  setText($('progress'), `Generating ${formatRows(lineCount)} log lines…`);
  await nextFrame();
  dataset = generateLogDataset(lineCount);
  uploadMs = null;
  uploadError = null;
  if (bridge.ok) {
    try {
      uploadMs = bridge.upload(dataset.bytes).ms;
    } catch (error) {
      uploadError = error.message;
    }
  }
  setText($('metric-dataset'), formatMB(dataset.byteLength));
  setText($('metric-dataset-sub'), `${dataset.lineCount.toLocaleString('en-US')} lines`);
  setText($('preview'), dataset.sampleLines.join('\n'));
  setText($('progress'), '');
}

// ------------------------------------------------------------------ rendering

function setPill(element, text, tone) {
  setText(element, text);
  if (tone) element.dataset.tone = tone;
  else delete element.dataset.tone;
}

function renderCard(kernel) {
  const { card } = kernel;
  const result = results.get(kernel.key);
  const rate = (ms) => (ms > 0 ? dataset.byteLength / 1e3 / ms : null);
  const rates = { wasm: rate(result?.wasm?.medianMs), js: rate(result?.js.medianMs) };
  const top = Math.max(rates.wasm ?? 0, rates.js ?? 0);

  for (const side of ['wasm', 'js']) {
    const timing = result?.[side];
    setText(role(card, `median-${side}`), timing ? formatMs(timing.medianMs) : '—');
    setText(role(card, `min-${side}`), timing ? formatMs(timing.minMs) : '—');
    setText(role(card, `rate-${side}`), rates[side] ? Math.round(rates[side]).toLocaleString('en-US') : '—');
    role(card, `bar-${side}`).style.width = rates[side] ? `${(rates[side] / top) * 100}%` : '0';
  }

  const speedup = role(card, 'speedup');
  const parity = role(card, 'parity');
  if (!result) {
    setPill(speedup, 'Not run');
    setPill(parity, 'Parity pending');
  } else if (!result.wasm) {
    setPill(speedup, result.error ? 'Blood WASM failed' : 'JS baseline', result.error ? 'bad' : undefined);
    setPill(parity, result.error ?? `JS RESULT: ${kernel.show(result.js.result)}`, result.error ? 'bad' : undefined);
  } else if (!result.match) {
    setPill(speedup, 'Not comparable', 'bad');
    setPill(parity, `MISMATCH: Blood ${kernel.show(result.wasm.result)} · JS ${kernel.show(result.js.result)}`, 'bad');
  } else {
    const ratio = speedupOf(result.wasm.medianMs, result.js.medianMs);
    setPill(speedup, formatSpeedup(ratio), ratio === null ? undefined : ratio >= 1 ? 'good' : 'slow');
    setPill(parity, `EXACT MATCH: ${kernel.show(result.js.result)}`, 'good');
  }
}

function renderSummary() {
  const done = [...results.values()];
  const compared = done.filter((r) => r.wasm);
  const mismatch = compared.some((r) => !r.match);
  const ratios = compared
    .filter((r) => r.match)
    .map((r) => speedupOf(r.wasm.medianMs, r.js.medianMs))
    .filter((ratio) => ratio !== null);
  const headline = $('headline');
  const note = $('headline-note');
  delete headline.dataset.tone;

  if (mismatch) {
    setText(headline, 'MISMATCH');
    headline.dataset.tone = 'bad';
    setText(note, 'Blood and JavaScript returned different outputs, so no speedup is claimed.');
  } else if (ratios.length) {
    const mean = geometricMean(ratios);
    setText(headline, formatSpeedup(mean));
    headline.dataset.tone = mean >= 1 ? 'good' : 'slow';
    setText(note, `Geometric mean of ${ratios.length} of ${KERNELS.length} kernels, exact same outputs.`);
  } else if (done.length) {
    setText(headline, 'JS baseline');
    setText(note, 'Blood WASM did not run, so there is nothing to compare.');
  } else {
    setText(headline, '—');
    setText(note, 'Press “Run All Benchmarks” to measure.');
  }

  const totals = totalTimes(done);
  setText($('total-wasm'), totals.wasm === null ? '—' : formatMs(totals.wasm));
  setText($('total-js'), totals.js === null ? '—' : formatMs(totals.js));
  setText($('upload-time'), uploadMs === null ? '—' : formatMs(uploadMs));
}

function invalidate(keys) {
  for (const kernel of KERNELS) {
    setText(role(kernel.card, 'caption'), kernel.caption(settings()));
    if (keys.includes(kernel.key)) results.delete(kernel.key);
    renderCard(kernel);
  }
  renderSummary();
  $('share-fallback').hidden = true;
  $('copy').disabled = busy || results.size === 0;
}

// ------------------------------------------------------------------ running

async function runKernel(kernel) {
  const current = settings();
  const options = { iterations: Number(controls.iterations.value) };
  const js = kernel.js(dataset.bytes, current);
  let error = uploadError;
  let prepared = null;

  if (bridge.ok && !error) {
    try {
      prepared = kernel.wasm(bridge, current);
      const measured = await measureEngines({ wasm: prepared.run, js }, options);
      const match = measured.wasm.stable && measured.js.stable && measured.wasm.result === measured.js.result;
      results.set(kernel.key, { ...measured, match });
      return;
    } catch (failure) {
      error = `Blood WASM error: ${failure.message}`;
    } finally {
      try {
        prepared?.cleanup?.();
      } catch (failure) {
        console.warn('Freeing the needle failed', failure);
      }
    }
  }

  const measured = await measureEngines({ js }, options);
  results.set(kernel.key, { ...measured, error });
}

async function run(kernels) {
  if (busy) return;
  setBusy(true);
  $('share-fallback').hidden = true;
  try {
    await ensureDataset();
    for (const kernel of kernels) {
      results.delete(kernel.key);
      renderCard(kernel);
    }
    renderSummary();
    for (const kernel of kernels) {
      setText($('progress'), `Running ${kernel.label}…`);
      await nextFrame();
      await runKernel(kernel);
      renderCard(kernel);
      renderSummary();
    }
    setText($('progress'), 'Done.');
  } catch (error) {
    console.error(error);
    setText($('progress'), `Benchmark failed: ${error.message}`);
  } finally {
    setBusy(false);
  }
}

// ------------------------------------------------------------------ copy

function shareText() {
  const kernels = KERNELS.filter((k) => results.has(k.key)).map((k) => {
    const { wasm, js, match } = results.get(k.key);
    return { label: k.label, wasmMs: wasm?.medianMs ?? null, jsMs: js.medianMs, match: match ?? null };
  });
  return formatShareText({
    lineCount: dataset.lineCount,
    byteLength: dataset.byteLength,
    iterations: Number(controls.iterations.value),
    rawSize: bridge.ok ? bridge.rawSize : null,
    gzipSize: bridge.ok ? bridge.gzipSize : null,
    kernels,
  });
}

async function copyResult() {
  const text = shareText();
  const button = $('copy');
  try {
    await navigator.clipboard.writeText(text);
    setText(button, 'Copied!');
    setTimeout(() => setText(button, 'Copy Result for X'), 1800);
  } catch {
    // No clipboard access (insecure origin or denied): offer the text for manual copying.
    const box = $('share-fallback');
    box.value = text;
    box.hidden = false;
    box.select();
    setText($('progress'), 'Clipboard unavailable — press Ctrl+C / ⌘C to copy the selected text.');
  }
}

// ------------------------------------------------------------------ events

function markChips() {
  for (const chip of $('chips').querySelectorAll('.chip')) {
    chip.setAttribute('aria-pressed', String(chip.dataset.needle === controls.pattern.value));
  }
}

const ALL = KERNELS.map((k) => k.key);

controls.rows.addEventListener('change', async () => {
  setBusy(true);
  invalidate(ALL);
  try {
    await ensureDataset();
    renderSummary();
  } catch (error) {
    console.error(error);
    setText($('progress'), `Could not build the dataset: ${error.message}`);
  } finally {
    setBusy(false);
  }
});
controls.iterations.addEventListener('change', () => invalidate(ALL));
controls.latency.addEventListener('input', () => {
  setText($('latency-value'), `${controls.latency.value} ms`);
  invalidate(['filter']);
});
controls.status.addEventListener('change', () => invalidate(['filter']));
controls.pattern.addEventListener('input', () => {
  markChips();
  invalidate(['pattern']);
});
$('chips').addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) return;
  controls.pattern.value = chip.dataset.needle;
  markChips();
  invalidate(['pattern']);
});
$('run-all').addEventListener('click', () => run(KERNELS));
$('copy').addEventListener('click', copyResult);
for (const kernel of KERNELS) {
  role(kernel.card, 'rerun').addEventListener('click', () => run([kernel]));
}

// ------------------------------------------------------------------ start-up

function showRuntime() {
  if (bridge.ok) {
    setText($('metric-raw'), formatKB(bridge.rawSize));
    setText($('metric-raw-sub'), `${bridge.rawSize.toLocaleString('en-US')} bytes`);
    setText($('metric-gzip'), bridge.gzipSize === null ? 'n/a' : formatKB(bridge.gzipSize));
    setPill($('runtime-status'), 'WASM Ready', 'good');
    setText($('runtime-sub'), 'Blood + JavaScript');
    return;
  }
  setText($('metric-raw'), '—');
  setText($('metric-gzip'), '—');
  setPill($('runtime-status'), 'JS Fallback', 'slow');
  setText($('runtime-sub'), 'JavaScript only');
  setText($('fallback-reason'), `(${bridge.reason})`);
  $('fallback-notice').hidden = false;
}

// Browsers restore form values on reload, so read the controls rather than assume defaults.
setText($('latency-value'), `${controls.latency.value} ms`);
markChips();
setBusy(true);
try {
  bridge = await createWasmBridge();
  showRuntime();
  await ensureDataset();
  invalidate(ALL);
} catch (error) {
  console.error(error);
  setText($('progress'), `Start-up failed: ${error.message}`);
} finally {
  setBusy(false);
}
