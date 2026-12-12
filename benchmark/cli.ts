import { resolve } from "node:path";
import type { ModelChoice, TrainerChoice } from "./modelComparison";
import { formatReport, runBenchmark } from "./runBenchmark";

interface ParsedArgs {
  data: string;
  users: number | "all";
  model: ModelChoice;
  includeSameDay: boolean;
  train: boolean;
  trainer: TrainerChoice;
  kfold: number;
  out: string;
}

const MODELS: readonly ModelChoice[] = ["fsrs-6", "fsrs-7", "both"];
const TRAINERS: readonly TrainerChoice[] = ["wasm", "ts"];

function isModel(value: string): value is ModelChoice {
  return (MODELS as readonly string[]).includes(value);
}

function isTrainer(value: string): value is TrainerChoice {
  return (TRAINERS as readonly string[]).includes(value);
}

function parseArgs(argv: string[]): ParsedArgs | null {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      return null;
    } else if (a === "--include-same-day") {
      args.includeSameDay = true;
    } else if (a === "--train") {
      args.train = true;
    } else if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }

  if (typeof args.data !== "string") {
    process.stderr.write(usage());
    throw new Error("--data <path> is required");
  }

  let users: number | "all" = 50;
  if (typeof args.users === "string") {
    if (args.users === "all") users = "all";
    else {
      const n = parseInt(args.users, 10);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--users must be a positive integer or "all", got "${args.users}"`);
      }
      users = n;
    }
  }

  let model: ModelChoice = "both";
  if (args.model !== undefined) {
    if (typeof args.model !== "string" || !isModel(args.model)) {
      throw new Error(`--model must be one of ${MODELS.join("|")}, got "${String(args.model)}"`);
    }
    model = args.model;
  }

  let trainer: TrainerChoice = "wasm";
  if (args.trainer !== undefined) {
    if (typeof args.trainer !== "string" || !isTrainer(args.trainer)) {
      throw new Error(`--trainer must be one of ${TRAINERS.join("|")}, got "${String(args.trainer)}"`);
    }
    trainer = args.trainer;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const out =
    typeof args.out === "string"
      ? args.out
      : resolve("benchmark", "results", `${stamp}.json`);

  let kfold = 1;
  if (typeof args.kfold === "string") {
    const k = parseInt(args.kfold, 10);
    if (!Number.isFinite(k) || k < 1) {
      throw new Error(`--kfold must be >= 1, got "${args.kfold}"`);
    }
    kfold = k;
  }

  return {
    data: resolve(args.data),
    users,
    model,
    includeSameDay: args.includeSameDay === true,
    train: args.train === true,
    trainer,
    kfold,
    out,
  };
}

function usage(): string {
  return `Usage: npm run benchmark -- --data <path> [--users N|all] [--model fsrs-6|fsrs-7|both]
                              [--include-same-day] [--train] [--trainer wasm|ts] [--kfold N] [--out <path>]

  --data <path>          Path to revlogs/ root (containing user_id=N/ subdirs)
  --users N|all          Number of users to evaluate (default 50)
  --model <m>            fsrs-6, fsrs-7 or both (default both). Both models are scored
                         on the same reviews: those a study day or more after the
                         card's previous review. FSRS-7 replays exact gaps from
                         elapsed_seconds and steps same-day reviews.
  --include-same-day     Also report FSRS-7 on all reviews, same-day ones included
                         (with --model fsrs-6: FSRS-6 on all reviews, as before)
  --train                Per user: train each model on the earlier reviews, score
                         default and trained weights on the later ones. Default
                         split: 80/20 chronological.
  --trainer wasm|ts      FSRS-6 trainer for --train: wasm = the compiled trainer
                         (default), ts = the in-house optimiser. FSRS-7 always uses
                         the compiled trainer.
  --kfold N              TimeSeriesSplit folds for --train (default 1 = 80/20).
                         Use 5 to match the srs-benchmark methodology.
  --out <path>           Output JSON path (default benchmark/results/<timestamp>.json)
  --help                 Show this help
`;
}

function describe(opts: ParsedArgs): string {
  const models = opts.model === "both" ? "FSRS-6 + FSRS-7" : opts.model.toUpperCase();
  if (!opts.train) return `${models} (default weights)`;
  const split = opts.kfold >= 2 ? `${opts.kfold}-fold TimeSeriesSplit` : "80/20 split";
  const trainer =
    opts.trainer === "ts" && opts.model !== "fsrs-7" ? "in-house optimiser for FSRS-6" : "compiled trainer";
  return `${models} (default vs per-user trained, ${split}, ${trainer})`;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) {
    process.stdout.write(usage());
    return;
  }
  process.stderr.write(`Benchmarking ${describe(opts)} on ${opts.users} users from ${opts.data}\n`);
  const result = await runBenchmark({
    dataPath: opts.data,
    users: opts.users,
    model: opts.model,
    includeSameDay: opts.includeSameDay,
    train: opts.train,
    trainer: opts.trainer,
    kfold: opts.kfold,
    outPath: opts.out,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  process.stdout.write(`\n${formatReport(result)}\noutput:            ${opts.out}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
