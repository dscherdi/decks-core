#!/bin/sh
# Builds assets/fsrs-trainer.wasm and assets/fsrs-trainer-simd.wasm; the fsrs crate needs a 2024-edition compiler.
set -e
cd "$(dirname "$0")"
TC=${FSRS_TOOLCHAIN:-+1.100.1}
export CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS='--cfg getrandom_backend="unsupported"'
cargo $TC build --target wasm32-unknown-unknown --release
CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS='--cfg getrandom_backend="unsupported" -C target-feature=+simd128' \
  cargo $TC build --target wasm32-unknown-unknown --release --target-dir target/simd
cp target/wasm32-unknown-unknown/release/fsrs_trainer.wasm ../../assets/fsrs-trainer.wasm
cp target/simd/wasm32-unknown-unknown/release/fsrs_trainer.wasm ../../assets/fsrs-trainer-simd.wasm
