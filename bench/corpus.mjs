#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

export const FIXTURE_REPO = "https://github.com/rspack-contrib/build-tools-performance.git";
export const FIXTURE_REVISION = "2ab170cfb8e9376a301d691ea05d01851e72f2d7";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT), "..");
export const DEFAULT_FIXTURE_DIR = path.join(ROOT, "fixture");
export const DEFAULT_CORPUS_PATH = path.join(ROOT, "results", "corpus.json.gz");

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;

export function loadCorpus(corpusPath = DEFAULT_CORPUS_PATH) {
  if (!existsSync(corpusPath)) {
    throw new Error(
      `Corpus file does not exist: ${corpusPath}\nPrepare it first with:\n  npm run corpus`,
    );
  }
  const rows = JSON.parse(gunzipSync(readFileSync(corpusPath)));
  let totalBytes = 0;
  const files = new Array(rows.length);
  const fileSet = new Set();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const bytes = Buffer.byteLength(row.source);
    totalBytes += bytes;
    fileSet.add(row.file);
    files[i] = {
      file: row.file,
      group: row.group,
      inGraph: row.inGraph,
      source: row.source,
      bytes,
    };
  }
  return { files, totalBytes, fileSet };
}

function runCommand(cmd, args, options = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...options });
}

function ensureFixture(fixtureDir) {
  if (!existsSync(path.join(fixtureDir, ".git"))) {
    mkdirSync(fixtureDir, { recursive: true });
    runCommand("git", ["init", fixtureDir]);
    runCommand("git", ["-C", fixtureDir, "remote", "add", "origin", FIXTURE_REPO]);
    runCommand("git", ["-C", fixtureDir, "fetch", "--depth=1", "origin", FIXTURE_REVISION]);
    runCommand("git", ["-C", fixtureDir, "checkout", "--detach", "FETCH_HEAD"]);
  }

  const dashboardDir = path.join(fixtureDir, "cases", "react-dashboard");
  if (!existsSync(path.join(dashboardDir, "node_modules"))) {
    runCommand(
      "pnpm",
      ["install", "--frozen-lockfile", "--filter", "performance-compare", "--filter", "react-dashboard"],
      {
        cwd: fixtureDir,
        env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: "true" },
      },
    );
  }

  return dashboardDir;
}

export async function buildCorpus(dashboardDir, outputPath = DEFAULT_CORPUS_PATH) {
  const root = realpathSync(dashboardDir);
  const outputDir = path.dirname(path.resolve(outputPath));
  mkdirSync(outputDir, { recursive: true });

  const prevCwd = process.cwd();
  process.chdir(root);
  process.env.NODE_ENV = "production";
  process.env.CASE = "react-dashboard";

  try {
    const require = createRequire(path.join(root, "package.json"));
    const { rspack } = require("@rspack/core");
    const { default: config } = await import(
      pathToFileURL(path.join(root, "rspack.config.mjs")).href
    );
    const { default: shared } = await import(
      pathToFileURL(path.resolve(root, config.extends)).href
    );
    const { extends: _ignored, ...overrides } = config;
    const graph = new Set();
    const src = path.join(root, "src");

    const compiler = rspack({
      ...shared,
      ...overrides,
      context: root,
      mode: "production",
      cache: false,
      module: { ...shared.module, ...overrides.module },
      output: {
        ...overrides.output,
        path: path.join(outputDir, "unused-build-output"),
        clean: false,
      },
      plugins: [
        ...overrides.plugins,
        {
          apply(c) {
            c.hooks.compilation.tap("SourceManifest", (compilation) => {
              compilation.hooks.finishModules.tap("SourceManifest", (modules) => {
                for (const m of modules) {
                  const file = m.resource?.split("?")[0];
                  if (file && SOURCE_FILE_RE.test(file)) {
                    graph.add(realpathSync(file));
                  }
                }
              });
            });
            c.hooks.shouldEmit.tap("SourceManifest", () => false);
          },
        },
      ],
    });

    const stats = await new Promise((resolve, reject) =>
      compiler.run((err, v) => (err ? reject(err) : resolve(v))),
    );
    await new Promise((resolve, reject) =>
      compiler.close((err) => (err ? reject(err) : resolve())),
    );
    if (stats.hasErrors()) {
      throw new Error(stats.toString({ all: false, errors: true, errorDetails: true }));
    }

    const sourceFiles = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && SOURCE_FILE_RE.test(entry.name))
      .map((entry) => realpathSync(path.join(entry.parentPath, entry.name)));

    const workspaceRoot = path.resolve(root, "../..");
    const rows = [...new Set([...sourceFiles, ...graph])]
      .map((file) => {
        const data = readFileSync(file, "utf8");
        const id = "/" + path.relative(workspaceRoot, file).split(path.sep).join("/");
        return {
          file: id,
          group: file.startsWith(src + path.sep) ? "app" : "deps",
          inGraph: graph.has(file),
          source: data,
        };
      })
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

    const payload = JSON.stringify(rows);
    const sha = createHash("sha256").update(payload).digest("hex");
    writeFileSync(outputPath, gzipSync(payload));

    const summary = rows.reduce((acc, row) => {
      const key = row.group + (row.inGraph ? "Graph" : "Extra");
      const item = (acc[key] ??= { files: 0, bytes: 0 });
      item.files++;
      item.bytes += Buffer.byteLength(row.source);
      return acc;
    }, {});

    console.log("Corpus written to", outputPath);
    console.log("Corpus SHA-256", sha);
    console.log(summary);
  } finally {
    process.chdir(prevCwd);
  }
}

function usage() {
  const rel = path.relative(process.cwd(), SCRIPT) || "bench/corpus.mjs";
  return `Usage:
  node ${rel} [dashboard-dir] [--output <file>]

If [dashboard-dir] is omitted, clones the pinned react-dashboard fixture into
${DEFAULT_FIXTURE_DIR}, installs its locked dependencies via pnpm, and writes
the compressed corpus to ${DEFAULT_CORPUS_PATH}.`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  const args = process.argv.slice(2);
  let dashboardDir = null;
  let outputPath = DEFAULT_CORPUS_PATH;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--output") {
      const value = args[++i];
      if (!value) {
        console.error("Missing value for --output");
        process.exit(1);
      }
      outputPath = path.resolve(value);
      continue;
    }
    if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}\n\n${usage()}`);
      process.exit(1);
    }
    if (dashboardDir !== null) {
      console.error(`Unexpected extra argument: ${arg}\n\n${usage()}`);
      process.exit(1);
    }
    dashboardDir = path.resolve(arg);
  }

  const resolvedDashboard = dashboardDir ?? ensureFixture(DEFAULT_FIXTURE_DIR);
  await buildCorpus(resolvedDashboard, outputPath);
}
