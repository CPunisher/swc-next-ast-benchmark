# SWC Next AST & JS plugin benchmark

Measure the JavaScript API `transformSync` and JS plugin performance of local SWC Next builds (`npm/transformer/dist/index.js` or `npm/core/dist/index.js`) across the [react-dashboard](https://github.com/rspack-contrib/build-tools-performance/tree/2ab170cfb8e9376a301d691ea05d01851e72f2d7/cases/react-dashboard) corpus.

## Setup

1. Download and build the pinned `react-dashboard` corpus into `results/corpus.json.gz`:

```sh
npm run corpus
```

This clones the pinned `rspack-contrib/build-tools-performance` revision into `fixture/`, installs its locked dependencies via `pnpm`, and writes `results/corpus.json.gz`. You can also pass an existing dashboard checkout path directly:

```sh
node bench/corpus.mjs /path/to/cases/react-dashboard
```

2. Build SWC Next in your local workspace (`../swc-next`):

```sh
cd ../swc-next
pnpm --filter @swc-next/transformer build --release
pnpm --filter @swc-next/transformer build:js
```

## Usage

### Benchmark the local workspace build

By default, `npm run bench` loads `../swc-next/npm/transformer/dist/index.js` (or `SWC_NEXT_ENTRY` if set):

```sh
npm run bench

# Or point to another local build entry (for example @swc-next/core)
node bench/run.mjs --entry ../swc-next/npm/core/dist/index.js

# Run built-in transformer only (without JS plugins)
node bench/run.mjs --plugins none
```

### Compare two local SWC Next builds (A/B)

Build both revisions with the same release profile and Node.js version, then pass the absolute path to each build's JS entry:

```sh
node bench/run.mjs \
  --baseline /absolute/path/to/baseline/npm/transformer/dist/index.js \
  --candidate /absolute/path/to/candidate/npm/transformer/dist/index.js
```

A negative percentage change means the candidate is faster.

### Options

| Flag | Default | Description |
| --- | --- | --- |
| `--entry <specifier>` | `../swc-next/npm/transformer/dist/index.js` | Single SWC Next entry path or package name |
| `--baseline <specifier>` | — | Baseline SWC Next entry path or package name (A/B mode) |
| `--candidate <specifier>` | — | Candidate SWC Next entry path or package name (A/B mode) |
| `--corpus <file>` | `./results/corpus.json.gz` | Path to the compressed corpus file |
| `--plugins <all\|none>` | `all` | Run all 5 JS plugins (`afterParse`) or built-in transformer only |
| `--comments <none\|all>` | `all` | SWC Next `comments` option |
| `--trials <count>` | `3` | Independent fresh Node.js processes per build |
| `--rounds <count>` | `3` | Timed full-corpus passes per process (keeps fastest round) |
| `--warmup <count>` | `128` | Evenly spaced corpus files transformed before timing |
| `--json <file>` | — | Write structured JSON results to a file |

## Plugins

All five plugins use SWC Next's `transformSync({ plugins })` `JsPlugin` interface (`stage: "afterParse"`):

| Plugin | Edit |
| --- | --- |
| `inline-env` | Replace direct reads of `process.env.NODE_ENV` with `"production"`. |
| `esm-extensions` | Resolve extensionless relative imports, exports, and literal dynamic imports inside the corpus and emit their JS output extensions. |
| `strip-jsx-markers` | Remove JSX attributes used for test IDs and dashboard readiness checks. |
| `fold-numbers` | Fold literal addition, subtraction, and multiplication that produce nonnegative safe integers. |
| `expand-shorthand` | Expand object-literal shorthand properties, preserving destructuring and `__proto__`. |

## Methodology

- Each trial runs in a fresh Node.js worker process (`--expose-gc`) to avoid cross-trial JIT and heap drift.
- In A/B comparison mode, baseline and candidate order alternates on every trial (`baseline -> candidate`, then `candidate -> baseline`, etc.).
- Module loading, corpus decompression, options construction, smoke checks, and warm-up happen outside the timer.
- Each trial runs GC before each timed full-corpus pass, records `bestMs` (the fastest round) to filter GC and scheduler spikes, and reports the median and trial range across all trials.
- Output character totals, per-plugin edit counts, and failures are verified deterministically across rounds and trials.
- Changes smaller than the observed trial spread are flagged as inconclusive.
