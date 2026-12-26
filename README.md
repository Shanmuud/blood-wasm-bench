# BLOODGLOW

Real-time 2D global illumination and neon light painting, computed **on the CPU** in
[Blood](https://blood-lang.org) `v0.0.23` WebAssembly, split-screen against plain JavaScript.

**Live:** https://shanmuud.github.io/blood-wasm-bench/

Left-drag to paint light. Right-drag to paint walls. Drag the divider to move between Blood and
JavaScript rendering the same scene.

## What it shows

- **No WebGL, no shaders.** A 192×108 light field is ray marched on the CPU and drawn with
  `putImageData`.
- **4-pixel lockstep SIMD128.** Four neighbouring pixels march the same ray direction, so each
  step is contiguous `v128` loads at one shared offset.
- **Zero host imports.** The `.wasm` needs nothing from JavaScript to run.
- **Zero heap allocations per frame**, read live from `std.perf.heap_allocs()`.
- **Checked overflow in release.** The "Trip Checked-Overflow Trap" button adds 1 to `i32::MAX`
  inside the `--release --opt 3` binary and catches the real `WebAssembly.RuntimeError`.
- **A live SIMD switch.** The same Blood source built with and without SIMD128, swapped without
  losing your painting.

The HUD shows speed and binary size for *your* machine. No benchmark numbers are quoted here:
open the page and read them.

## Run it

```sh
npx serve web
```

Any static server works. Opening `index.html` from disk does not, because module workers need HTTP.

## Build the WASM

Needs Blood `v0.0.23` and LLVM (`wasm-ld`) on `PATH`.

```sh
./script/build_wasm.sh      # or script/build_wasm.ps1 on Windows
```

This writes the SIMD and scalar binaries and `web/wasm/manifest.json` into `web/wasm/`.

## Test

```sh
node tests/verify_ui.mjs    # page, workers and protocol
./script/test               # repository test suite
```

The UI tests need Node 22.12 or later (tested on Node 24) and no npm packages.

## Methodology

- Blood and JavaScript each run in their own Web Worker, unthrottled, so a slow frame on one side
  never stalls the other.
- Both receive the same presets, brush strokes, ray tables, resolution, ray count and step count.
  The scene handling around the kernels is one shared JavaScript module.
- The JavaScript engine uses flat `Float32Array`s and allocates nothing per frame in its kernels.
  It does its radiance maths in ordinary doubles and rounds only the ray throughput to `f32`, so
  a pixel can differ from Blood's by 1/255. If you can make the baseline faster, please send a
  pull request.
- The milliseconds shown time only the render and tone-map kernels. FPS counts frames the engine
  produced, which can exceed your screen's refresh rate.
- Each engine writes into a preallocated framebuffer (for Blood, a view of linear memory). The
  worker copies it once into a recycled transferable buffer before `putImageData`.
- The parity pill re-renders the current scene on both sides from clean buffers, without the orb,
  and compares every pixel. It reports "bit-exact" or the largest difference it found.
- Speed depends on the machine, the browser and SIMD. Turn SIMD off and measure again before
  drawing conclusions about the language.

MIT licensed.
