# FSRS benchmark harness

Internal validation of [src/algorithm/fsrs.ts](../src/algorithm/fsrs.ts) (FSRS-6) and [src/algorithm/fsrs7.ts](../src/algorithm/fsrs7.ts) (FSRS-7) against real Anki review-history data using the methodology of [open-spaced-repetition/srs-benchmark](https://github.com/open-spaced-repetition/srs-benchmark). This is **not** shipped with the plugin — it exists to detect FSRS-math regressions when we touch the algorithms, and to compare the two models on the same reviews.

## What it does

For each user in the dataset, group reviews by card and walk them chronologically. Before each (non-first) review, ask the model to predict retrievability `p`. Compare to the actual outcome `y = (rating != 1)`. Aggregate and report:

- **LogLoss** — `-mean(y log p + (1-y) log(1-p))`
- **RMSE(bins)** — calibration error binned by `(elapsed_days, review_count, lapses)`
- **AUC** — discrimination

How each model replays a card:

- **FSRS-6** goes through the scheduler's `FSRS.updateCard` with whole study-day gaps (`elapsed_days`); a same-day review takes the short-term step. Unchanged from earlier versions of the harness.
- **FSRS-7** goes through `fsrs7Init` / `fsrs7Recall` / `fsrs7Step` with the **exact fractional gap** between the card's reviews (`elapsed_seconds / 86400`) and steps every review, same-day ones included — that is how it runs in the app. When a log has no `elapsed_seconds`, FSRS-7 falls back to whole days for that review; the console reports the share of gaps that came from seconds.

**Which reviews are scored.** By default both models are scored on exactly the same reviews: those a study day or more after the card's previous review (`elapsed_days >= 1`, the dataset's own day rollover). This mirrors `scoreModels` in [src/algorithm/model-comparison.ts](../src/algorithm/model-comparison.ts). The harness checks per user that both models scored the same count and fails the user otherwise. With `--include-same-day`, FSRS-7 is additionally reported on all reviews, same-day ones included (with `--model fsrs-6` alone, FSRS-6 is reported on all reviews as before).

Default weights are the shipped `STANDARD` set for FSRS-6 and `FSRS7_DEFAULT_WEIGHTS` for FSRS-7. With `--train`, each model is also trained per user (see below).

## Getting the data

The dataset is **gated** — you must accept license terms on HuggingFace before downloading.

1. Visit https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k and accept the license.
2. Authenticate (`huggingface-cli login` or set `HF_TOKEN` env var).
3. Download the `revlogs/` subtree. The dataset is Hive-partitioned per user (`user_id=N/`), so you can grab a small slice instead of the full 15.7 GB.

Tiny slice (50 users, single-digit MB):

```bash
mkdir -p benchmark/data
huggingface-cli download open-spaced-repetition/anki-revlogs-10k \
  --repo-type dataset \
  --include "revlogs/user_id=1/**" "revlogs/user_id=2/**" ... "revlogs/user_id=50/**" \
  --local-dir benchmark/data
```

Or download everything (15.7 GB):

```bash
huggingface-cli download open-spaced-repetition/anki-revlogs-10k \
  --repo-type dataset --include "revlogs/**" \
  --local-dir benchmark/data
```

Resulting layout:

```
benchmark/data/revlogs/
  user_id=1/
    <some>.parquet
  user_id=2/
    ...
```

`benchmark/data/` is gitignored. A download without `--local-dir` lands in `~/.cache/huggingface/hub/datasets--open-spaced-repetition--anki-revlogs-10k/snapshots/<hash>/revlogs`, which works as `--data` too.

Columns read: `card_id`, `day_offset`, `rating`, `elapsed_days`, `elapsed_seconds` (seconds since the card's previous review, `-1` for its first; rows are stored in chronological order — see the dataset card).

## Running

```bash
# Synthetic-data smoke test (no dataset needed; runs FSRS-6 and FSRS-7, default and trained)
npm run benchmark:smoke

# FSRS-6 vs FSRS-7 with default weights (--model both is the default)
npm run benchmark -- --data benchmark/data/revlogs --users 50

# ...plus FSRS-7 on all reviews, same-day ones included
npm run benchmark -- --data benchmark/data/revlogs --users 50 --include-same-day

# Default vs per-user trained, both models, 80/20 chronological split
npm run benchmark -- --data benchmark/data/revlogs --users 50 --train

# Same, srs-benchmark style: 5-fold TimeSeriesSplit
npm run benchmark -- --data benchmark/data/revlogs --users 50 --train --kfold 5

# One model only (FSRS-6 alone reproduces the earlier harness output)
npm run benchmark -- --data benchmark/data/revlogs --users 50 --model fsrs-6
npm run benchmark -- --data benchmark/data/revlogs --users 50 --model fsrs-7

# Full dataset
npm run benchmark -- --data benchmark/data/revlogs --users all

# All flags
npm run benchmark -- --help
```

| Flag | Meaning |
|------|---------|
| `--data <path>` | `revlogs/` root containing `user_id=N/` partitions (required) |
| `--users N\|all` | Users to evaluate, in id order (default 50) |
| `--model fsrs-6\|fsrs-7\|both` | Models to replay (default `both`) |
| `--include-same-day` | Adds FSRS-7 rows scored on all reviews |
| `--train` | Per-user train/evaluate split, default and trained weights side by side |
| `--trainer wasm\|ts` | FSRS-6 trainer for `--train`: the compiled trainer (default) or the in-house TS optimiser. FSRS-7 always uses the compiled trainer |
| `--kfold N` | TimeSeriesSplit folds for `--train` (default 1 = one 80/20 split) |
| `--out <path>` | JSON output (default `benchmark/results/<timestamp>.json`, gitignored) |

### Per-user training (`--train`)

Per user, reviews are put in chronological order and split: one 80/20 split by default, or sklearn-style `TimeSeriesSplit` with `--kfold N` (the first chunk is only ever trained on, as in srs-benchmark). For each fold:

1. Each selected model is trained on the fold's earlier reviews with the compiled trainer (`assets/fsrs-trainer-simd.wasm`, falling back to `assets/fsrs-trainer.wasm` if the runtime rejects SIMD) via `createWasmTrainer` — the module the app trains with. FSRS-6 gets gaps in whole study days; FSRS-7 gets exact gaps, same-day reviews included. Trained FSRS-7 weights pass through `clampFsrs7Weights`, as in the app.
2. The card histories up to the fold's end are replayed with default and with trained weights; only the fold's later reviews are scored, so each scored review carries the state built from all earlier reviews.

Folds with fewer than 100 training reviews are skipped. If any model fails to train on a fold, the fold is skipped for every model, so all rows stay on the same reviews; skip reasons are counted in the output.

### Output

The console prints one row per series:

```
series                            reviews  LogLoss  RMSE(bins)     AUC  mean p  mean y  |  RMSE/user  AUC/user
FSRS-6 default                    ...
FSRS-6 trained                    ...            (--train only)
FSRS-7 default                    ...
FSRS-7 trained                    ...            (--train only)
FSRS-7 default, all reviews       ...            (--include-same-day only)
FSRS-7 trained, all reviews       ...            (--include-same-day and --train)
```

- **reviews** — predictions scored. The non-"all reviews" rows always share the same count.
- **LogLoss, RMSE(bins), AUC, mean p, mean y** — over all users' predictions pooled.
- **RMSE/user, AUC/user** — computed per user, then averaged weighted by each user's scored reviews (closer to how srs-benchmark reports; per-user log loss weighted this way equals the pooled log loss, so it is not repeated). Users whose AUC is undefined (all recalled or all forgotten) are left out of these two columns.

Then:

- **Win rates** — `FSRS-7 default beats FSRS-6 default on log loss for X% of users (wins/users)`: the share of users whose own log loss is lower for the first series on the same reviews. With `--train` also trained FSRS-7 vs trained FSRS-6 (the head-to-head that matters), and trained vs default per model (a training sanity check: it should be well above 50% on real data).
- **replay per 100k reviews** — wall time per model for replaying (stepping every review, predicting the scored ones), divided by reviews stepped. FSRS-6 replays through `updateCard`, which builds a card object and dates per review, so it is not a pure-math comparison with FSRS-7.
- **training per user** — mean / median / max wall time per user, all of a user's folds together, per model.
- **FSRS-7 gaps from elapsed_seconds** — should read 100% on anki-revlogs-10k; less means some FSRS-7 gaps fell back to whole days.

The JSON file holds the same: `series[]` (each with pooled `metrics` including the bin table, and `perUser` with every user's summary), `winRates[]`, `timing` per model, `gaps`, fold counts and skip reasons, and the options.

## Interpreting results

Sanity envelope for default-weight FSRS-6:

| Metric    | Bad        | OK           | Suspicious |
|-----------|------------|--------------|------------|
| LogLoss   | > 0.50     | 0.38–0.45    | < 0.30     |
| AUC       | < 0.60     | 0.65–0.72    | > 0.80     |
| RMSE-bins | > 0.20     | 0.05–0.15    | < 0.03     |

A "Suspicious" result usually means the math accidentally got information about the future (peeking at the rating before predicting). Investigate the replay loop.

A "Bad" result means our impl diverges from FSRS-6 math. Compare against [py-fsrs](https://github.com/open-spaced-repetition/py-fsrs) running on the same slice with default weights to localize the bug.

### FSRS-7

Reference values from the [srs-benchmark README](https://github.com/open-spaced-repetition/srs-benchmark) (read 2026-12-12; per-user means over TimeSeriesSplit test folds on anki-revlogs-10k, 9,999 collections without same-day reviews, 10,000 with):

| srs-benchmark row | Same-day reviews | LogLoss | RMSE(bins) | AUC |
|---|---|---|---|---|
| FSRS-7 default param. | not evaluated | 0.3620 | 0.0910 | 0.7029 |
| FSRS-7 (trained) | not evaluated | 0.3401 | 0.0634 | 0.7167 |
| FSRS-6 (trained) | not evaluated | 0.3460 | 0.0653 | 0.7034 |
| FSRS-7 default param. | evaluated | 0.3399 | 0.0895 | 0.7283 |
| FSRS-7 (trained) | evaluated | 0.3206 | 0.06148 | 0.7475 |

srs-benchmark has no default-weight FSRS-6 row, and our default rows are pooled over all of a user's reviews rather than averaged over test folds, so these are reference points, not targets. What follows from them for default-weight FSRS-7:

- **Absolute:** the FSRS-6 envelope above applies unchanged as a coarse bound (srs-benchmark's default FSRS-7 sits within 0.02 LogLoss of trained FSRS-6).
- **Relative, same run (heuristic, not from srs-benchmark):** default FSRS-7 LogLoss within about ±0.03 of default FSRS-6 on the same reviews; the full 10k has 0.3470 vs 0.3511 ([RESULTS.md](RESULTS.md#fsrs-7)). A larger gap either way points at the replay (gaps, same-day stepping) rather than the model.
- **All reviews vs spaced only:** the "all reviews" row should have higher AUC than the spaced-only row. Its LogLoss can go either way, since it depends on how often same-day reviews are recalled (lower in the full 10k, higher in the first 50 users); compare the same-day reviews against a constant guess at their recall rate instead. Same-day LogLoss no better than that guess suggests the gaps are wrong (for example whole days where seconds were expected).
- **Trained:** trained FSRS-7 should beat its default on most users, and beat trained FSRS-6 on pooled LogLoss with `--kfold 5` (srs-benchmark: 0.3401 vs 0.3460). Which srs-benchmark FSRS-7 variant the compiled trainer matches ("FSRS-7", "recency", "sched. penalties": 0.3370–0.3401) is unverified.

## Files

- [cli.ts](cli.ts) — argument parsing, entrypoint
- [loadDataset.ts](loadDataset.ts) — discovers user partitions, reads revlogs via hyparquet
- [replayEngine.ts](replayEngine.ts) — per-card chronological replay through `FSRS` (FSRS-6) and the FSRS-7 functions, over a scoring window
- [modelComparison.ts](modelComparison.ts) — per-user default-weight replay and train/evaluate folds for the selected models
- [compiledTrainer.ts](compiledTrainer.ts) — loads the compiled trainer and shapes a user's reviews as its input
- [metrics.ts](metrics.ts) — LogLoss, RMSE-bins, AUC, pooled and per user
- [runBenchmark.ts](runBenchmark.ts) — orchestrates load → replay/train → metrics → results.json and the console report
- [timeSeriesSplit.ts](timeSeriesSplit.ts) — sklearn-style TimeSeriesSplit
- [trainAndEval.ts](trainAndEval.ts) — `--train` options and the in-house FSRS-6 optimiser per user (`--trainer ts`)
- [smoke.ts](smoke.ts) — synthetic-data smoke test: FSRS-6 replay, FSRS-6 vs FSRS-7 default, trained with both trainers (no dataset needed)
- [specCheck.ts](specCheck.ts) — FSRS-6 primitives against py-fsrs reference math (`npm run benchmark:spec-check`)
- [compareOptimizers.ts](compareOptimizers.ts) — in-house FSRS-6 optimiser vs fsrs-rs (`npm run benchmark:compare`)
- [build.mjs](build.mjs) — esbuild bundle step (produces `.bundle/*.cjs`)

## Methodology references

- y label definition: [features/base.py L217](https://github.com/open-spaced-repetition/srs-benchmark/blob/main/features/base.py) — `y = (rating != 1) ? 1 : 0`
- RMSE-bins formula: [utils.py rmse_matrix](https://github.com/open-spaced-repetition/srs-benchmark/blob/main/utils.py)
- Same-day and seconds options (`--short`, `--secs`), result tables: [srs-benchmark README](https://github.com/open-spaced-repetition/srs-benchmark)
- Dataset schema: https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k
