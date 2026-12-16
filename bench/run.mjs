#!/usr/bin/env node

// Timing methodology adapted from js-parser-benchmark-t3code:
// warm up outside the clock, run multiple rounds per fresh Node.js process,
// keep each process's fastest round to reduce GC and scheduler noise,
// alternate baseline/candidate order across trials, and report the median.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { DEFAULT_CORPUS_PATH, FIXTURE_REVISION, loadCorpus } from "./corpus.mjs";
import { createPlugins, PLUGIN_NAMES } from "./plugins.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT), "..");
const DEFAULT_ENTRY =
  process.env.SWC_NEXT_ENTRY ??
  path.resolve(ROOT, "../swc-next/npm/transformer/dist/index.js");

function usage() {
  const rel = path.relative(process.cwd(), SCRIPT) || "bench/run.mjs";
  return `Usage:
  Single build:
    node ${rel} [--entry <path-or-pkg>] [options]

  Compare two SWC Next builds:
    node ${rel} --baseline <path-or-pkg> --candidate <path-or-pkg> [options]

Options:
  --entry <specifier>      Single SWC Next entry path or package (default: ${DEFAULT_ENTRY})
  --baseline <specifier>   Baseline SWC Next entry path or package
  --candidate <specifier>  Candidate SWC Next entry path or package
  --corpus <file>          Path to corpus.json.gz (default: ${DEFAULT_CORPUS_PATH})
  --plugins <all|none>     Run all 5 JS plugins or built-in transformer only (default: all)
  --comments <none|all>    SWC Next comments mode (default: all)
  --trials <count>         Independent fresh Node.js trials per build (default: 3)
  --rounds <count>         Timed full-corpus passes per trial, keeping best (default: 3)
  --warmup <count>         Evenly spaced files to warm up per trial (default: 128)
  --json <file>            Write structured JSON summary to file
  --help                   Show this help message`;
}

function detectGitRevision(entryPath) {
  try {
    const dir = path.dirname(entryPath);
    const rev = execFileSync("git", ["-C", dir, "rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!rev) return null;
    const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain", "-uno"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dirty ? `${rev} (dirty)` : rev;
  } catch {
    return null;
  }
}

function hashFile(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 12);
}

function resolveEntry(specifier) {
  const looksLikePath =
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    /\.[cm]?js$/.test(specifier) ||
    existsSync(specifier);
  if (!looksLikePath) {
    return { label: specifier, importUrl: specifier, isPath: false, revision: null };
  }
  const resolved = path.resolve(specifier);
  if (!existsSync(resolved)) {
    throw new Error(
      `Transformer entry does not exist: ${resolved}\nBuild it in swc-next first, e.g.:\n  pnpm --filter @swc-next/transformer build --release && pnpm --filter @swc-next/transformer build:js`,
    );
  }
  return {
    label: resolved,
    importUrl: pathToFileURL(resolved).href,
    isPath: true,
    revision: detectGitRevision(resolved),
  };
}

function parsePositiveInt(flag, value, { allowZero = false } = {}) {
  const n = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${flag} must be an integer >= ${min}`);
  }
  return n;
}

function parseArgs(args) {
  const options = {
    entry: null,
    baseline: null,
    candidate: null,
    corpus: DEFAULT_CORPUS_PATH,
    plugins: "all",
    comments: "all",
    trials: 3,
    rounds: 3,
    warmup: 128,
    json: null,
  };

  const validValueFlags = [
    "--entry",
    "--baseline",
    "--candidate",
    "--corpus",
    "--plugins",
    "--comments",
    "--trials",
    "--rounds",
    "--warmup",
    "--json",
  ];

  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--help" || key === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (!validValueFlags.includes(key)) {
      throw new Error(`Unknown option: ${key}\n\n${usage()}`);
    }
    const value = args[++i];
    if (value === undefined) {
      throw new Error(`Missing value for ${key}`);
    }
    switch (key) {
      case "--entry":
        options.entry = value;
        break;
      case "--baseline":
        options.baseline = value;
        break;
      case "--candidate":
        options.candidate = value;
        break;
      case "--corpus":
        options.corpus = value;
        break;
      case "--plugins":
        if (value !== "all" && value !== "none") {
          throw new Error(`--plugins must be "all" or "none"`);
        }
        options.plugins = value;
        break;
      case "--comments":
        if (value !== "none" && value !== "all") {
          throw new Error(`--comments must be "none" or "all"`);
        }
        options.comments = value;
        break;
      case "--trials":
        options.trials = parsePositiveInt(key, value);
        break;
      case "--rounds":
        options.rounds = parsePositiveInt(key, value);
        break;
      case "--warmup":
        options.warmup = parsePositiveInt(key, value, { allowZero: true });
        break;
      case "--json":
        options.json = path.resolve(value);
        break;
    }
  }

  if (options.entry && (options.baseline || options.candidate)) {
    throw new Error("--entry cannot be combined with --baseline or --candidate");
  }
  if (options.candidate && !options.baseline) {
    throw new Error("--candidate requires --baseline");
  }
  if (options.baseline && !options.candidate) {
    throw new Error("--baseline requires --candidate (use --entry for a single build)");
  }

  options.corpus = path.resolve(options.corpus);
  if (!existsSync(options.corpus)) {
    throw new Error(
      `Corpus file does not exist: ${options.corpus}\nPrepare it first with:\n  npm run corpus`,
    );
  }

  if (options.baseline && options.candidate) {
    options.mode = "compare";
    options.baseline = resolveEntry(options.baseline);
    options.candidate = resolveEntry(options.candidate);
  } else {
    options.mode = "single";
    options.entry = resolveEntry(options.entry ?? DEFAULT_ENTRY);
  }
  return options;
}

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function formatRange(values) {
  return `${Math.min(...values).toFixed(1)}–${Math.max(...values).toFixed(1)}`;
}

function throughputMiBPerSec(bytes, ms) {
  return bytes / (1024 * 1024) / (ms / 1000);
}

function runSmokeCheck(transformSync, pluginsMode, comments) {
  const smokeFileSet = new Set(["/demo/helper.ts"]);
  const smokeState = { file: "/demo/entry.tsx", counts: new Array(PLUGIN_NAMES.length).fill(0) };
  const smokePlugins = pluginsMode === "all" ? createPlugins(smokeFileSet, smokeState) : undefined;
  const source =
    'import { k } from "./helper"; const name: string = process.env.NODE_ENV; const el = <p data-testid="p" title={name}>{k}</p>; export const obj = {name, sum: 2 + 3};';

  const result = transformSync(source, {
    filename: "/demo/entry.tsx",
    comments,
    ...(smokePlugins ? { plugins: smokePlugins } : {}),
  });
  assert.equal(typeof result.code, "string");
  assert.deepEqual(result.diagnostics, []);

  if (pluginsMode === "all") {
    assert.deepEqual(smokeState.counts, [1, 1, 1, 1, 1]);
    assert.match(result.code, /helper\.js/);
    assert.match(result.code, /["']production["']/);
    assert.doesNotMatch(result.code, /data-testid/);
    assert.match(result.code, /name:\s*name/);
    assert.match(result.code, /sum:\s*5/);
    assert.throws(
      () =>
        transformSync("const =", {
          filename: "/demo/broken.js",
          comments,
          plugins: smokePlugins,
        }),
      SyntaxError,
    );
  } else {
    const broken = transformSync("const =", {
      filename: "/demo/broken.js",
      comments,
    });
    assert.ok(broken.diagnostics.some((d) => d.severity === "error"));
  }
}

async function worker(config) {
  const mod = await import(config.entry.importUrl);
  if (typeof mod.transformSync !== "function") {
    throw new Error(`transformSync is missing from ${config.entry.label}`);
  }
  const { transformSync } = mod;

  runSmokeCheck(transformSync, config.plugins, config.comments);

  const { files, totalBytes, fileSet } = loadCorpus(config.corpus);
  const state = { file: "", counts: new Array(PLUGIN_NAMES.length).fill(0) };
  const plugins = config.plugins === "all" ? createPlugins(fileSet, state) : undefined;

  const entries = files.map((file) => ({
    file: file.file,
    source: file.source,
    options: {
      filename: file.file,
      comments: config.comments,
      ...(plugins ? { plugins } : {}),
    },
  }));

  // Warm up on evenly spaced files outside the timer.
  const warmupCount = Math.min(config.warmup, entries.length);
  for (let i = 0; i < warmupCount; i++) {
    const entry = entries[Math.floor((i * entries.length) / warmupCount)];
    state.file = entry.file;
    try {
      transformSync(entry.source, entry.options);
    } catch {
      // Any transform failure is captured during the timed rounds.
    }
  }

  const samples = [];
  let expectedOutputChars = null;
  let expectedCounts = null;
  let expectedFailures = null;

  for (let round = 0; round < config.rounds; round++) {
    if (typeof global.gc === "function") global.gc();
    state.counts.fill(0);
    let outputChars = 0;
    const failures = [];

    const start = performance.now();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      state.file = entry.file;
      try {
        const res = transformSync(entry.source, entry.options);
        outputChars += res.code.length;
      } catch (error) {
        failures.push({
          index: i,
          path: entry.file,
          message: stripVTControlCharacters(String(error?.message ?? error)).slice(0, 1600),
        });
      }
    }
    const elapsedMs = performance.now() - start;
    samples.push(elapsedMs);

    const roundCounts = [...state.counts];
    if (expectedOutputChars === null) {
      expectedOutputChars = outputChars;
      expectedCounts = roundCounts;
      expectedFailures = failures;
    } else {
      assert.equal(outputChars, expectedOutputChars, "Non-deterministic output length across rounds");
      assert.deepEqual(roundCounts, expectedCounts, "Non-deterministic plugin edit counts across rounds");
      assert.deepEqual(
        failures.map((f) => f.index),
        expectedFailures.map((f) => f.index),
        "Non-deterministic failures across rounds",
      );
    }
  }

  process.stdout.write(
    JSON.stringify({
      bestMs: Math.min(...samples),
      samples,
      files: entries.length,
      passed: entries.length - expectedFailures.length,
      bytes: totalBytes,
      outputChars: expectedOutputChars,
      pluginCounts: expectedCounts,
      failures: expectedFailures,
    }),
  );
}

function runTrial(options, entry, label, trial) {
  process.stderr.write(`${label} trial ${trial}/${options.trials}\n`);
  const config = {
    entry,
    corpus: options.corpus,
    plugins: options.plugins,
    comments: options.comments,
    rounds: options.rounds,
    warmup: options.warmup,
  };
  const child = spawnSync(process.execPath, ["--expose-gc", SCRIPT, "--worker"], {
    input: JSON.stringify(config),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(`${label} trial ${trial} failed:\n${child.stderr || child.stdout}`);
  }
  const result = JSON.parse(child.stdout);
  if (!Number.isFinite(result.bestMs) || !Number.isFinite(result.outputChars)) {
    throw new Error(`Invalid worker output for ${label} trial ${trial}`);
  }
  return result;
}

function verifyConsistency(label, runs) {
  const first = runs[0];
  const firstFailIndices = first.failures.map((f) => f.index);
  for (let i = 1; i < runs.length; i++) {
    assert.equal(runs[i].outputChars, first.outputChars, `${label}: outputChars mismatch across trials`);
    assert.deepEqual(runs[i].pluginCounts, first.pluginCounts, `${label}: pluginCounts mismatch across trials`);
    assert.deepEqual(
      runs[i].failures.map((f) => f.index),
      firstFailIndices,
      `${label}: failure list mismatch across trials`,
    );
  }
}

function summarizeRuns(runs) {
  const bestValues = runs.map((r) => r.bestMs);
  const medianMs = median(bestValues);
  const minMs = Math.min(...bestValues);
  const maxMs = Math.max(...bestValues);
  const bytes = runs[0].bytes;
  return {
    medianMs,
    minMs,
    maxMs,
    spreadMs: maxMs - minMs,
    throughputMiBPerSec: throughputMiBPerSec(bytes, medianMs),
    files: runs[0].files,
    passed: runs[0].passed,
    bytes,
    outputChars: runs[0].outputChars,
    pluginCounts: runs[0].pluginCounts,
    failures: runs[0].failures,
    trials: runs.map((r, index) => ({
      trial: index + 1,
      bestMs: r.bestMs,
      samples: r.samples,
    })),
  };
}

function formatPluginCounts(counts) {
  return PLUGIN_NAMES.map((name, i) => `${name}: ${counts[i]}`).join(", ");
}

function formatEntryLine(prefix, entry) {
  return entry.revision
    ? `- ${prefix}: \`${entry.label}\` (rev \`${entry.revision}\`)`
    : `- ${prefix}: \`${entry.label}\``;
}

function formatOutput(options, summary) {
  const cpu = os.cpus()[0]?.model ?? "unknown CPU";
  const mib = (summary.bytes / (1024 * 1024)).toFixed(1);
  const lines = [
    `## SWC Next transformer & JS plugin benchmark`,
    "",
    `Node ${process.version} · ${cpu} · ${summary.files} files (${mib} MiB, fixture \`${FIXTURE_REVISION.slice(0, 12)}\`, sha256 \`${summary.corpus.sha256}\`) · ${options.trials} trials × ${options.rounds} rounds (best per trial, median across trials; lower is better)`,
    `Options: \`plugins: "${options.plugins}"\`, \`comments: "${options.comments}"\`, warmup ${options.warmup} files`,
    "",
  ];

  if (options.mode === "compare") {
    const base = summary.baseline;
    const cand = summary.candidate;
    const changePct = summary.changePercent;
    const baseRange = formatRange(base.trials.map((t) => t.bestMs));
    const candRange = formatRange(cand.trials.map((t) => t.bestMs));

    lines.push(formatEntryLine("Baseline", options.baseline));
    lines.push(formatEntryLine("Candidate", options.candidate));
    if (options.plugins === "all") {
      lines.push(`- Plugin edits: ${formatPluginCounts(base.pluginCounts)}`);
    }
    lines.push("");
    lines.push(
      "| Corpus | Passed | MiB | Baseline ms | Candidate ms | Change | Baseline range ms | Candidate range ms | Baseline MiB/s | Candidate MiB/s |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    lines.push(
      `| react-dashboard | ${base.passed}/${base.files} | ${mib} | ${base.medianMs.toFixed(1)} | ${cand.medianMs.toFixed(1)} | ${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}% | ${baseRange} | ${candRange} | ${base.throughputMiBPerSec.toFixed(1)} | ${cand.throughputMiBPerSec.toFixed(1)} |`,
    );

    if (
      base.outputChars !== cand.outputChars ||
      base.passed !== cand.passed ||
      JSON.stringify(base.pluginCounts) !== JSON.stringify(cand.pluginCounts)
    ) {
      lines.push("");
      lines.push(
        `Warning: baseline and candidate produced different transform results (baseline: ${base.passed}/${base.files} passed, ${base.outputChars} chars; candidate: ${cand.passed}/${cand.files} passed, ${cand.outputChars} chars).`,
      );
    }
    if (summary.inconclusive) {
      lines.push("");
      lines.push(
        `Note: median delta (${summary.diffMs.toFixed(1)} ms) is smaller than the observed trial spread (${summary.maxSpreadMs.toFixed(1)} ms); treat as inconclusive and rerun under quieter load.`,
      );
    }
  } else {
    const res = summary.result;
    const range = formatRange(res.trials.map((t) => t.bestMs));
    lines.push(formatEntryLine("Entry", options.entry));
    if (options.plugins === "all") {
      lines.push(`- Plugin edits: ${formatPluginCounts(res.pluginCounts)}`);
    }
    lines.push("");
    lines.push("| Corpus | Passed | MiB | Median ms | Range ms | Throughput (MiB/s) | Output chars |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    lines.push(
      `| react-dashboard | ${res.passed}/${res.files} | ${mib} | ${res.medianMs.toFixed(1)} | ${range} | ${res.throughputMiBPerSec.toFixed(1)} | ${res.outputChars} |`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

try {
  if (process.argv[2] === "--worker") {
    await worker(JSON.parse(readFileSync(0, "utf8")));
  } else {
    const options = parseArgs(process.argv.slice(2));
    const corpusSha256 = hashFile(options.corpus);

    let report;
    if (options.mode === "compare") {
      const trials = { baseline: [], candidate: [] };
      for (let trial = 1; trial <= options.trials; trial++) {
        const order = trial % 2 ? ["baseline", "candidate"] : ["candidate", "baseline"];
        for (const label of order) {
          trials[label].push(runTrial(options, options[label], label, trial));
        }
      }
      verifyConsistency("baseline", trials.baseline);
      verifyConsistency("candidate", trials.candidate);
      const baseline = summarizeRuns(trials.baseline);
      const candidate = summarizeRuns(trials.candidate);
      const diffMs = Math.abs(candidate.medianMs - baseline.medianMs);
      const maxSpreadMs = Math.max(baseline.spreadMs, candidate.spreadMs);
      report = {
        mode: "compare",
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0]?.model ?? "unknown",
        corpus: {
          path: options.corpus,
          fixtureRevision: FIXTURE_REVISION,
          sha256: corpusSha256,
          files: baseline.files,
          bytes: baseline.bytes,
        },
        options: {
          plugins: options.plugins,
          comments: options.comments,
          trials: options.trials,
          rounds: options.rounds,
          warmup: options.warmup,
        },
        files: baseline.files,
        bytes: baseline.bytes,
        baseline: {
          entry: options.baseline.label,
          revision: options.baseline.revision,
          ...baseline,
        },
        candidate: {
          entry: options.candidate.label,
          revision: options.candidate.revision,
          ...candidate,
        },
        changePercent: (candidate.medianMs / baseline.medianMs - 1) * 100,
        diffMs,
        maxSpreadMs,
        inconclusive: diffMs < maxSpreadMs,
      };
    } else {
      const runs = [];
      for (let trial = 1; trial <= options.trials; trial++) {
        runs.push(runTrial(options, options.entry, "swc-next", trial));
      }
      verifyConsistency("swc-next", runs);
      const result = summarizeRuns(runs);
      report = {
        mode: "single",
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0]?.model ?? "unknown",
        corpus: {
          path: options.corpus,
          fixtureRevision: FIXTURE_REVISION,
          sha256: corpusSha256,
          files: result.files,
          bytes: result.bytes,
        },
        options: {
          plugins: options.plugins,
          comments: options.comments,
          trials: options.trials,
          rounds: options.rounds,
          warmup: options.warmup,
        },
        files: result.files,
        bytes: result.bytes,
        result: {
          entry: options.entry.label,
          revision: options.entry.revision,
          ...result,
        },
      };
    }

    if (options.json) {
      mkdirSync(path.dirname(options.json), { recursive: true });
      writeFileSync(options.json, JSON.stringify(report, null, 2) + "\n");
    }

    const markdown = formatOutput(options, report);
    process.stdout.write(markdown);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
