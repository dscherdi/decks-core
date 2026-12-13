# Benchmark results

Headline numbers from running [the harness](README.md) against the [open-spaced-repetition/anki-revlogs-10k](https://huggingface.co/datasets/open-spaced-repetition/anki-revlogs-10k) dataset. Methodology: replay each user's review history through our `FSRS` class with shipped STANDARD default weights, no per-user training, same-day reviews filtered.

This file is documentation only — re-run the harness yourself for fresh numbers; the JSON outputs are gitignored.

## Spec conformance

`npm run benchmark:spec-check` validates each FSRS-6 primitive against the [py-fsrs](https://github.com/open-spaced-repetition/py-fsrs) reference math on a grid of inputs.

| Status | Date | Notes |
|--------|------|-------|
| ✅ 1396/1396 cases bit-exact (Δ = 0) | 2026-05-04 | After fixes to `forgettingStability` (added FSRS-6 short-term cap) and `nextDifficulty` (use unclamped D₀(Easy) as mean-reversion anchor) |

If a future change to [src/algorithm/fsrs.ts](../src/algorithm/fsrs.ts) breaks any primitive, spec-check fails in <1 second. This is the primary regression-detection mechanism — stronger than aggregate metrics, which can hide formula-level bugs.

## Aggregate metrics

| Run | Date | Users | Predictions | LogLoss | RMSE-bins | AUC | Mean p | Mean y |
|-----|------|-------|-------------|---------|-----------|-----|--------|--------|
| Pre-fix full | 2026-05-04 | 10,000 | 443,279,950 | 0.3443 | 0.0350 | 0.7609 | 0.8542 | 0.8622 |
| Post-fix 500 | 2026-05-04 | 500 | 20,408,022 | 0.3510 | 0.0339 | 0.7588 | 0.8528 | 0.8589 |

Reference: per-user-trained FSRS-6 from the [srs-benchmark](https://github.com/open-spaced-repetition/srs-benchmark) README reports LogLoss 0.346 / RMSE-bins 0.065 / AUC 0.703. Our default-weight numbers are competitive on a different methodology (no train/test split, all reviews evaluated). Calibration agrees with empirical recall to within 1 percentage point on 443M predictions.

## Bug fixes 2026-05-04

The cross-check turned up two real divergences from the FSRS-6 spec, both fixed:

1. **`forgettingStability`** missed the FSRS-6 short-term cap. Now: `min(long_term_formula, S / e^(w[17]·w[18]))` — bounds post-lapse stability at ~0.952·S so a lapse can never increase stability. Worst-case per-call delta from spec was 0.468 (95% relative).
2. **`nextDifficulty`** used clamped `D₀(Easy) = 1` as the mean-reversion anchor. Spec uses unclamped `D₀(Easy) ≈ -4.807`. Per-call delta ~5.77e-3.

Aggregate-metric impact was small (sub-0.001 on LogLoss/AUC at 500-user slice) because both bugs only matter at edge inputs. The fix is about correctness, not headline numbers.

## FSRS-7

`npm run benchmark` now replays FSRS-6 and FSRS-7 side by side ([README](README.md#fsrs-7)): both scored on the same reviews (a study day or more after the card's previous one), FSRS-7 with exact gaps from `elapsed_seconds` and same-day reviews stepped. All runs on an Apple Silicon Mac, Node 22: the full 10k finished 2026-12-13, the smaller slices ran 2026-12-12.

### All 10,000 users, trained on the first 80%

`--users all --train --include-same-day` (80/20 chronological split, compiled trainer, SIMD build), 4 h 2 min. Each user's weights are trained on the first 80% of their reviews, and every series is scored on the last 20%. 727.7 M reviews replayed, all with gaps from `elapsed_seconds`; 10,000 users trained, none skipped.

| Series | Predictions | LogLoss | RMSE-bins | AUC | Mean p | Mean y | LogLoss/user | RMSE/user | AUC/user |
|--------|-------------|---------|-----------|-----|--------|--------|--------------|-----------|----------|
| FSRS-6 default | 94,371,795 | 0.3511 | 0.0399 | 0.7592 | 0.8496 | 0.8585 | 0.3529 | 0.0933 | 0.6725 |
| FSRS-6 trained | 94,371,795 | 0.3337 | 0.0290 | 0.7979 | 0.8492 | 0.8585 | 0.3360 | 0.0726 | 0.6926 |
| FSRS-7 default | 94,371,795 | 0.3470 | 0.0331 | 0.7625 | 0.8594 | 0.8585 | 0.3490 | 0.0909 | 0.6747 |
| FSRS-7 trained | 94,371,795 | 0.3241 | 0.0180 | 0.8073 | 0.8554 | 0.8585 | 0.3264 | 0.0653 | 0.7048 |
| FSRS-7 default, all reviews | 128,768,303 | 0.3506 | 0.0320 | 0.7865 | 0.8494 | 0.8472 | 0.3522 | 0.0954 | 0.7009 |
| FSRS-7 trained, all reviews | 128,768,303 | 0.3269 | 0.0188 | 0.8261 | 0.8460 | 0.8472 | 0.3286 | 0.0683 | 0.7334 |

The per-user columns are means weighted by each user's predictions, over the 9,769 users with both outcomes in their test reviews (9,807 counting same-day reviews).

- **Who wins, per user (9,996 users with test reviews):** FSRS-7 default beats FSRS-6 default for 62.9%, FSRS-7 trained beats FSRS-6 trained for 76.3%. Training beats the defaults for 75.1% (FSRS-6) and 80.9% (FSRS-7).
- **Same-day reviews:** the 34.4 M same-day reviews are harder (81.6% recalled against 85.8%), so the all-reviews rows have a higher pooled log loss than the spaced rows. On those reviews alone FSRS-7 default scores 0.3604 against 0.4770 for a constant guess at their recall rate (24% lower); on spaced reviews it is 0.3470 against 0.4077 (15% lower). In the first 50 users the same-day reviews are the easier ones, and there the all-reviews rows are lower (80/20 split: 0.4002 against 0.4660).
- **Speed:** replay per 100k reviews FSRS-6 619 ms (through `updateCard`), FSRS-7 139 ms. Training per user: FSRS-6 mean 52 ms (median 18 ms, max 3.93 s), FSRS-7 mean 225 ms (median 87 ms, max 15.8 s).

### Smaller slices

Default weights, all of each user's reviews scored (pooled):

| Run | Users | Predictions | Model | LogLoss | RMSE-bins | AUC | Mean p | Mean y |
|-----|-------|-------------|-------|---------|-----------|-----|--------|--------|
| Default 500 | 500 | 20,408,022 | FSRS-6 | 0.3510 | 0.0339 | 0.7588 | 0.8528 | 0.8589 |
| Default 500 | 500 | 20,408,022 | FSRS-7 | 0.3485 | 0.0306 | 0.7588 | 0.8601 | 0.8589 |

The FSRS-6 row reproduces "Post-fix 500" above exactly, so the refactored replay leaves FSRS-6 unchanged. FSRS-7 has the lower log loss for 64.0% of users (320/500). Replay per 100k reviews: FSRS-6 600 ms (through `updateCard`), FSRS-7 103 ms.

Per-user trained, 5-fold TimeSeriesSplit, first 50 users (`--train --kfold 5 --include-same-day`), test folds only:

| Series | Predictions | LogLoss | RMSE-bins | AUC |
|--------|-------------|---------|-----------|-----|
| FSRS-6 default | 993,977 | 0.4174 | 0.0480 | 0.7519 |
| FSRS-6 trained | 993,977 | 0.3844 | 0.0348 | 0.8052 |
| FSRS-7 default | 993,977 | 0.4173 | 0.0528 | 0.7523 |
| FSRS-7 trained | 993,977 | 0.3779 | 0.0271 | 0.8106 |
| FSRS-7 default, all reviews | 1,597,461 | 0.3844 | 0.0446 | 0.7834 |
| FSRS-7 trained, all reviews | 1,597,461 | 0.3523 | 0.0240 | 0.8290 |

Trained FSRS-7 beats trained FSRS-6 on log loss for 70% of users (35/50); training beats the defaults for 80% (FSRS-6) and 82% (FSRS-7). Training time per user, all 5 folds, compiled trainer (SIMD build): FSRS-6 mean 77 ms (median 54 ms, max 236 ms), FSRS-7 mean 398 ms (median 218 ms, max 1.51 s). The first 50 users are harder than the 500-user average (default FSRS-6 LogLoss 0.41 vs 0.35), so compare rows within a run, not across runs.

## Re-running

```bash
DS=~/.cache/huggingface/hub/datasets--open-spaced-repetition--anki-revlogs-10k/snapshots/<hash>/revlogs

# Spec-check (always run before/after FSRS edits)
npm run benchmark:spec-check

# Tiny smoke (no dataset)
npm run benchmark:smoke

# 500 users (~3 min)
npm run benchmark -- --data "$DS" --users 500

# Full 10k (~70 min, ~328 MB peak heap)
npm run benchmark -- --data "$DS" --users all

# FSRS-6 vs FSRS-7, default vs trained, srs-benchmark split (~2 min per 50 users)
npm run benchmark -- --data "$DS" --users 500 --train --kfold 5 --include-same-day

# FSRS-6 vs FSRS-7 on all users, trained on the first 80% (~4 h)
npm run benchmark -- --data "$DS" --users all --train --include-same-day --out full10k.json
```
