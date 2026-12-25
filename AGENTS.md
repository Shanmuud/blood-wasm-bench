# blood-wasm-bench — Agent Guide

Interactive browser benchmark comparing **Blood (`v0.0.23`) compiled to WebAssembly (`wasm32-unknown`)** vs pure **JavaScript** on real structured log/JSON scanning and numeric workloads, with live throughput + raw/gzipped `.wasm` size reporting.

## Toolchain & Syntax
- **Blood binary:** `C:\Users\Rishi Kanth\.blood\bin\blood.exe` (native Windows `v0.0.23` already installed).
- **ALWAYS read `.claude/skills/blood/SKILL.md`** and `.claude/skills/blood/references/traps.md` before writing any `.blood` code!
- **Target:** `blood build --target wasm32-unknown --emit cdylib` (requires `wasm-ld` / LLVM on `PATH`).

## Verification (`prove_it`)
- `prove_it` is wired globally and in `.claude/prove_it/config.json`.
- Follow `.claude/rules/testing.md`, `.claude/rules/done.md`, and `.claude/rules/ui-design.md`.
- Run `./script/test_fast` during inner loops and `./script/test` before finishing, then `prove_it signal done`.
- Never edit `.claude/prove_it/config.json` or bypass hooks.
