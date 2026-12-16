import { posix } from "node:path";

const { dirname, extname, resolve } = posix;

export const PLUGIN_NAMES = [
  "inline-env",
  "esm-extensions",
  "strip-jsx-markers",
  "fold-numbers",
  "expand-shorthand",
];

const MARKERS = new Set([
  "data-testid",
  "data-test-id",
  "data-benchmark-ready",
  "data-insights-ready",
]);

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];

function createLiteral(value, original) {
  return {
    type: "Literal",
    start: original.start,
    end: original.end,
    value,
    raw: JSON.stringify(value),
  };
}

function outputName(resolvedPath, name, fileSet) {
  for (const stem of ["", "/index"]) {
    for (const extension of EXTENSIONS) {
      if (!fileSet.has(resolvedPath + stem + extension)) continue;
      const out =
        extension === ".mts" || extension === ".mjs"
          ? ".mjs"
          : extension === ".cts" || extension === ".cjs"
            ? ".cjs"
            : ".js";
      return name + stem + out;
    }
  }
  return undefined;
}

export function resolveModule(name, file, fileSet) {
  if ((!name.startsWith("./") && !name.startsWith("../")) || extname(name)) {
    return undefined;
  }
  const resolved = resolve(dirname(file), name);
  return outputName(resolved, name, fileSet);
}

/**
 * Create the 5 SWC Next JsPlugin objects that run in `transformSync({ plugins })`.
 *
 * `state` is a mutable per-file object (`{ file: string, counts: number[] }`)
 * updated by the runner before each `transformSync` call.
 */
export function createPlugins(fileSet, state) {
  function inlineEnv(node, ctx) {
    if (node.computed || node.optional || node.property.name !== "NODE_ENV") {
      return;
    }
    const env = node.object;
    if (
      env.type !== "MemberExpression" ||
      env.computed ||
      env.optional ||
      env.property.name !== "env"
    ) {
      return;
    }
    if (env.object.type !== "Identifier" || env.object.name !== "process") {
      return;
    }
    const parent = ctx.parent;
    if (
      parent &&
      ((ctx.key === "left" && parent.type === "AssignmentExpression") ||
        parent.type === "UpdateExpression" ||
        (parent.type === "UnaryExpression" && parent.operator === "delete"))
    ) {
      return;
    }
    ctx.replace(createLiteral("production", node));
    state.counts[0]++;
  }

  function resolveImport(node) {
    const source = node.source;
    if (!source || source.type !== "Literal" || typeof source.value !== "string") {
      return;
    }
    const next = resolveModule(source.value, state.file, fileSet);
    if (next !== undefined) {
      node.source = createLiteral(next, source);
      state.counts[1]++;
    }
  }

  function stripMarker(node, ctx) {
    if (node.name.type === "JSXIdentifier" && MARKERS.has(node.name.name)) {
      ctx.remove();
      state.counts[2]++;
    }
  }

  function foldNumbers(node, ctx) {
    const op = node.operator;
    if (op !== "+" && op !== "-" && op !== "*") return;
    const left = node.left;
    if (left.type !== "Literal" || typeof left.value !== "number") return;
    const right = node.right;
    if (right.type !== "Literal" || typeof right.value !== "number") return;
    const result =
      op === "+"
        ? left.value + right.value
        : op === "-"
          ? left.value - right.value
          : left.value * right.value;
    if (!Number.isSafeInteger(result) || result < 0 || Object.is(result, -0)) {
      return;
    }
    ctx.replace(createLiteral(result, node));
    state.counts[3]++;
  }

  function expandShorthand(node, ctx) {
    if (
      !node.shorthand ||
      node.computed ||
      node.kind !== "init" ||
      node.key.name === "__proto__" ||
      ctx.parent?.type !== "ObjectExpression"
    ) {
      return;
    }
    node.shorthand = false;
    state.counts[4]++;
  }

  return [
    {
      name: PLUGIN_NAMES[0],
      stage: "afterParse",
      visitor: { MemberExpression: inlineEnv },
    },
    {
      name: PLUGIN_NAMES[1],
      stage: "afterParse",
      visitor: {
        ImportDeclaration: resolveImport,
        ExportNamedDeclaration: resolveImport,
        ExportAllDeclaration: resolveImport,
        ImportExpression: resolveImport,
      },
    },
    {
      name: PLUGIN_NAMES[2],
      stage: "afterParse",
      visitor: { JSXAttribute: stripMarker },
    },
    {
      name: PLUGIN_NAMES[3],
      stage: "afterParse",
      visitor: { BinaryExpression: { leave: foldNumbers } },
    },
    {
      name: PLUGIN_NAMES[4],
      stage: "afterParse",
      visitor: { Property: expandShorthand },
    },
  ];
}
