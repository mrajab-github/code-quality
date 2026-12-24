#!/usr/bin/env node
// Patchwork check, used by every project: patchwork makes the app slower and harder to grow, so it is a red light.
// Code is read with the TypeScript parser that this package brings along, whatever version the project uses,
// so words inside strings and comments never count as code.
//
//   1. type-checks-off    comments that switch TypeScript or ESLint checks off, anywhere; the `any` type,
//                         `as unknown as` and ts-expect-error comments in shipped code.
//   2. tests-dont-count   test.only / .skip / .todo / .fixme (a skip with a condition that can change
//                         and a written reason is fine), retries above 0, passWithNoTests, continue-on-error.
//   3. swallowed-error    an empty catch block, or `.catch(() => {})`, in shipped code, unless a
//                         comment inside it says why nothing has to happen.
//   4. left-for-later     comments in shipped code that leave work for later (see LATER_WORDS).
//   5. forced-install     npm overrides, a patches/ folder, patch-package, forced or legacy-peer
//                         installs; the CSS important flag in styles.
//   6. copied-code        the same function body (names ignored) of MIN_COPY_TOKENS tokens or more
//                         in two places.
//
// There is no list of exceptions: fix the code. Test code (see isTestFile) may use `any`,
// `as unknown as` and ts-expect-error, and may leave catch blocks empty.
//
// Run in the project's folder:  patch-check [--root <dir>]   (exit 1 when any rule is broken)

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { SyntaxKind, LanguageVariant } from "typescript/ast";
import { createScanner } from "typescript/ast/scanner";
import { API } from "typescript/sync";

/** The names of the rules, as they are printed. */
export const RULES = {
  typeChecksOff: "type-checks-off",
  testsDontCount: "tests-dont-count",
  swallowedError: "swallowed-error",
  leftForLater: "left-for-later",
  forcedInstall: "forced-install",
  copiedCode: "copied-code",
};

/** A function body this long (in tokens) or longer may exist only once. */
export const MIN_COPY_TOKENS = 40;

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".expo", "web-build", ".wrangler", "coverage", "test-results", "playwright-report"]);
/** The kinds of files that are read as code. */
export const CODE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const STYLE_EXT = new Set([".css", ".scss", ".sass", ".less", ".html", ".htm"]);
const YAML_EXT = new Set([".yml", ".yaml"]);
const TEST_DIRS = new Set(["tests", "testing", "__tests__", "e2e", "fixtures"]);
const TEST_NAME = /\.(?:test|spec|screen)\.[cm]?[jt]sx?$/;
const CONFIG_NAME = /(?:^|[./])(?:playwright|jest|vitest|vite)\.config\.[cm]?[jt]s$/;

const TEST_ROOTS = new Set(["test", "it", "describe", "suite", "bench", "context"]);
const NOT_COUNTED = new Set(["only", "skip", "todo", "fixme"]);
const CONDITIONAL_OK = new Set(["skip", "fixme"]);
const SHORTCUT_CALLS = new Set(["xit", "xtest", "xdescribe", "fit", "fdescribe"]);

const LATER_WORDS = [/\b(?:TODO|FIXME|HACK|XXX)\b/, /\b(?:todo|fixme|hack)\s*:/i, /\bwork-?arounds?\b/i, /\bquick[- ]?fix(?:es|ed)?\b/i];
const IMPORTANT_FLAG = /!\s*important\b/i;

/** A path with forward slashes, on Windows too. */
export const toPosix = (p) => p.split(sep).join("/");

/** Test code: test files, test folders, the shared test helpers. Everything else is shipped code. */
export function isTestFile(relPath) {
  const parts = toPosix(relPath).split("/");
  const name = parts[parts.length - 1] ?? "";
  if (TEST_NAME.test(name)) return true;
  if (/^test\.[cm]?[jt]sx?$/.test(name)) return true;
  return parts.slice(0, -1).some((d) => TEST_DIRS.has(d));
}

const isTestConfig = (relPath) => CONFIG_NAME.test(basename(relPath));

// ---------------------------------------------------------------- the TypeScript parser

/** A TypeScript parser session (one native TypeScript process). Call close() when done. */
export function createParser(cwd) {
  const api = new API({ cwd });
  return {
    /** Parse `text` as the file at absolute `path`; the result is a TypeScript SourceFile. */
    parse(path, text) {
      return api.createSourceFile(toPosix(path), text);
    },
    close() {
      api.close();
    },
  };
}

const TOKEN_LEAVES = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.JsxText,
  SyntaxKind.JsxTextAllWhiteSpaces,
]);

const STRING_KINDS = new Set([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
]);

const FUNCTION_KINDS = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
]);

const children = (node) => {
  const list = [];
  node.forEachChild((c) => void list.push(c));
  return list;
};

/**
 * Every token and every comment of the file, in order. Literals, names and other leaves come from
 * the parser's nodes; only the text between nodes (punctuation, keywords, comments) is scanned, so
 * the inside of a string, template or regular expression is never read as code or as a comment.
 * Names become "$" so copies with other names still match.
 */
export function tokenize(sf, text, variant) {
  const tokens = [];
  const comments = [];
  const scanner = createScanner(false, variant);
  const scan = (start, end) => {
    if (end <= start) return;
    scanner.setText(text, start, end - start);
    let last = start;
    for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
      const at = scanner.getTokenStart();
      if (scanner.getTokenEnd() <= last && at >= last) break; // no progress: the range is used up
      last = scanner.getTokenEnd();
      if (kind === SyntaxKind.SingleLineCommentTrivia || kind === SyntaxKind.MultiLineCommentTrivia) {
        comments.push({ pos: at, end: last, text: scanner.getTokenText() });
      } else if (kind !== SyntaxKind.WhitespaceTrivia && kind !== SyntaxKind.NewLineTrivia) {
        tokens.push({ pos: at, text: scanner.getTokenText() });
      }
    }
  };
  const visit = (node) => {
    const kids = children(node);
    if (kids.length === 0) {
      if (TOKEN_LEAVES.has(node.kind)) {
        const at = node.getStart(sf);
        scan(node.pos, at);
        tokens.push({ pos: at, text: node.kind === SyntaxKind.Identifier || node.kind === SyntaxKind.PrivateIdentifier ? "$" : text.slice(at, node.end) });
      } else {
        scan(node.pos, node.end);
      }
      return;
    }
    let at = node.pos;
    for (const kid of kids) {
      scan(at, kid.pos);
      visit(kid);
      at = kid.end;
    }
    scan(at, node.end);
  };
  visit(sf);
  return { tokens, comments };
}

/** The tokens from `start` up to `end`, joined into one key. */
function tokenRange(tokens, start, end) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].pos < start) lo = mid + 1;
    else hi = mid;
  }
  const list = [];
  for (let i = lo; i < tokens.length && tokens[i].pos < end; i++) list.push(tokens[i].text);
  return list;
}

// ---------------------------------------------------------------- rules 1 to 5 in code

const isStringLike = (node) => node !== undefined && STRING_KINDS.has(node.kind);
const isFunctionLike = (node) => node !== undefined && (node.kind === SyntaxKind.ArrowFunction || node.kind === SyntaxKind.FunctionExpression);
/** The words of a comment, without its marks. */
export const words = (s) => s.replace(/^\/\/|^\/\*+|\*+\/$/g, "").match(/[\p{L}\p{N}'-]+/gu) ?? [];
/** Text that says why: three words or more. Used for comments and for the reason of a skip. */
export const saysWhyText = (text) => words(text).length >= 3;
const saysWhy = (comment) => saysWhyText(comment.text);

/** Names that are fixed values, not something that changes from run to run. */
const CONSTANT_NAMES = new Set(["undefined", "NaN", "Infinity"]);
const TYPE_WRAPPERS = new Set([SyntaxKind.AsExpression, SyntaxKind.SatisfiesExpression, SyntaxKind.TypeAssertionExpression, SyntaxKind.NonNullExpression]);

/**
 * True when `expr` can change from run to run: it reads at least one name (a variable, a parameter,
 * `process.env.CI`, a call). `true`, `1`, `1 === 1`, `!0`, `"x" !== ""` or `undefined` never change, so a
 * skip with one of them as its "condition" skips the test every time. Types after `as`/`satisfies`
 * are not read; for a callback condition only its body counts, because its parameters alone change nothing.
 */
function readsAName(expr) {
  if (!expr) return false;
  if (isFunctionLike(expr)) return readsAName(expr.body);
  if (expr.kind === SyntaxKind.Identifier) return !CONSTANT_NAMES.has(expr.text);
  if (expr.kind === SyntaxKind.ThisKeyword) return true;
  if (TYPE_WRAPPERS.has(expr.kind)) return readsAName(expr.expression);
  return children(expr).some(readsAName);
}

function propertyNameText(name) {
  if (!name) return undefined;
  if (name.kind === SyntaxKind.Identifier || name.kind === SyntaxKind.StringLiteral) return name.text;
  return undefined;
}

/** The left-most name of `a.b.c` (here `a`). */
function rootName(expr) {
  let e = expr;
  while (e && e.kind === SyntaxKind.PropertyAccessExpression) e = e.expression;
  return e && e.kind === SyntaxKind.Identifier ? e.text : undefined;
}

/** True when `node` swallows everything: an empty body (no comment saying why) or `undefined`/`null`. */
function swallows(fn, comments) {
  const body = fn.body;
  if (!body) return false;
  const inside = comments.some((c) => c.pos >= fn.getStart() && c.end <= fn.end && saysWhy(c));
  if (inside) return false;
  if (body.kind === SyntaxKind.Block) return body.statements.length === 0;
  return (
    body.kind === SyntaxKind.NullKeyword ||
    body.kind === SyntaxKind.VoidExpression ||
    (body.kind === SyntaxKind.Identifier && body.text === "undefined")
  );
}

/**
 * Rules 1 to 5 for one parsed code file. `relPath` decides shipped code or test code. Returns the
 * violations ({ rule, file, line, message, fix }) and the function bodies for the copy check.
 */
export function checkSourceFile(relPath, text, sf) {
  const file = toPosix(relPath);
  const shipped = !isTestFile(file);
  const testSetup = !shipped || isTestConfig(file);
  const variant = /x$/.test(extname(file)) ? LanguageVariant.JSX : LanguageVariant.Standard;
  const out = [];
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const add = (rule, pos, message, fix) => out.push({ rule, file, line: lineOf(pos), message, fix });

  const { tokens, comments } = tokenize(sf, text, variant);
  for (const c of comments) {
    if (/@ts-ignore\b/.test(c.text)) add(RULES.typeChecksOff, c.pos, "a ts-ignore comment switches type checks off", "fix the type error instead");
    if (/@ts-nocheck\b/.test(c.text)) add(RULES.typeChecksOff, c.pos, "a ts-nocheck comment switches type checks off for the whole file", "remove it and fix the type errors");
    if (/\beslint-disable/.test(c.text)) add(RULES.typeChecksOff, c.pos, "an eslint-disable comment switches a lint rule off", "remove it and fix what the rule reports");
    if (shipped && /@ts-expect-error\b/.test(c.text)) {
      add(RULES.typeChecksOff, c.pos, "a ts-expect-error comment in shipped code hides a type error", "fix the types (only tests may prove that wrong code fails to compile)");
    }
    if (shipped) {
      const hit = LATER_WORDS.map((re) => c.text.match(re)).find(Boolean);
      if (hit) add(RULES.leftForLater, c.pos, `the comment leaves work for later ("${hit[0]}")`, "do the work now, or open a GitHub issue for it and remove the comment");
    }
  }

  const bodies = [];
  const visit = (node) => {
    const k = node.kind;
    // 1. type checks switched off in shipped code
    if (shipped && k === SyntaxKind.AnyKeyword) add(RULES.typeChecksOff, node.getStart(), "the `any` type switches type checks off", "write the real type, or `unknown` and narrow it");
    if (shipped && (k === SyntaxKind.AsExpression || k === SyntaxKind.TypeAssertionExpression)) {
      let inner = node.expression;
      while (inner && inner.kind === SyntaxKind.ParenthesizedExpression) inner = inner.expression;
      if (inner && (inner.kind === SyntaxKind.AsExpression || inner.kind === SyntaxKind.TypeAssertionExpression) && inner.type?.kind === SyntaxKind.UnknownKeyword) {
        add(RULES.typeChecksOff, node.getStart(), "`as unknown as` forces a type the compiler does not agree with", "fix the types so a direct value of the right type is used");
      }
    }
    // 2. tests that don't count
    if (k === SyntaxKind.PropertyAccessExpression && NOT_COUNTED.has(node.name?.text) && TEST_ROOTS.has(rootName(node.expression))) {
      const call = node.parent?.kind === SyntaxKind.CallExpression && node.parent.expression === node ? node.parent : undefined;
      const args = call?.arguments ?? [];
      const reasoned =
        CONDITIONAL_OK.has(node.name.text) && args.length >= 2 && !isStringLike(args[0]) && readsAName(args[0]) && isStringLike(args[1]) && saysWhyText(args[1].text ?? "");
      if (!reasoned) {
        add(
          RULES.testsDontCount,
          node.getStart(),
          `\`.${node.name.text}\` makes tests not count`,
          "run every test; a skip needs a condition that can change (it reads a name, not only fixed values) and a reason of three words or more, e.g. test.skip(!isMobile, \"a laptop screen does not turn\")",
        );
      }
    }
    if (k === SyntaxKind.CallExpression && node.expression.kind === SyntaxKind.Identifier && SHORTCUT_CALLS.has(node.expression.text)) {
      add(RULES.testsDontCount, node.getStart(), `\`${node.expression.text}\` skips or focuses tests`, "use test/describe so every test runs");
    }
    if (k === SyntaxKind.PropertyAssignment || k === SyntaxKind.ShorthandPropertyAssignment) {
      const name = propertyNameText(node.name);
      if (name === "passWithNoTests") add(RULES.testsDontCount, node.getStart(), "passWithNoTests lets a run with no tests pass", "remove it: no tests found must be a failure");
      if (testSetup && (name === "retries" || name === "retry")) {
        const init = node.initializer;
        if (!(init && init.kind === SyntaxKind.NumericLiteral && Number(init.text) === 0)) {
          add(RULES.testsDontCount, node.getStart(), `\`${name}\` must be 0: a test that passes on a second try hides a real failure`, "find why the test fails sometimes and fix that");
        }
      }
    }
    if (testSetup && k === SyntaxKind.CallExpression && node.expression.kind === SyntaxKind.PropertyAccessExpression && node.expression.name?.text === "retryTimes") {
      const arg = node.arguments[0];
      if (!(arg && arg.kind === SyntaxKind.NumericLiteral && Number(arg.text) === 0)) {
        add(RULES.testsDontCount, node.getStart(), "retryTimes re-runs failing tests until they pass", "find why the test fails sometimes and fix that");
      }
    }
    // 3. swallowed errors
    if (shipped && k === SyntaxKind.CatchClause && node.block.statements.length === 0) {
      const why = comments.some((c) => c.pos >= node.block.getStart() && c.end <= node.block.end && saysWhy(c));
      if (!why) add(RULES.swallowedError, node.getStart(), "an empty catch swallows the error", "handle the error, or write inside the block why nothing has to happen");
    }
    if (shipped && k === SyntaxKind.CallExpression && node.expression.kind === SyntaxKind.PropertyAccessExpression) {
      const method = node.expression.name?.text;
      const handler = method === "catch" ? node.arguments[0] : method === "then" ? node.arguments[1] : undefined;
      if (isFunctionLike(handler) && swallows(handler, comments)) {
        add(RULES.swallowedError, node.expression.name.getStart(), `\`.${method}\` with a handler that does nothing swallows the error`, "handle the error, or write inside the handler why nothing has to happen");
      }
    }
    // 5. the CSS important flag in inline styles of shipped code
    if (shipped && STRING_KINDS.has(k) && IMPORTANT_FLAG.test(node.text ?? "")) {
      add(RULES.forcedInstall, node.getStart(), "a style forces itself over others with the important flag", "fix the selector or the order of the styles");
    }
    // 6. collected here, compared across files later
    if (FUNCTION_KINDS.has(k) && node.body) {
      const start = node.body.getStart();
      const body = tokenRange(tokens, start, node.body.end);
      if (body.length >= MIN_COPY_TOKENS) bodies.push({ file, line: lineOf(start), start, end: node.body.end, key: body.join("\u0001"), size: body.length });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return { violations: out, bodies };
}

// ---------------------------------------------------------------- rule 6 across files

/** Function bodies that appear more than once. Bodies inside a reported copy are not reported again. */
export function findCopies(bodies) {
  const groups = new Map();
  for (const b of bodies) {
    const list = groups.get(b.key);
    if (list) list.push(b);
    else groups.set(b.key, [b]);
  }
  const copies = [...groups.values()].filter((g) => g.length > 1);
  const all = copies.flat();
  const nested = (b) => all.some((o) => o !== b && o.file === b.file && o.start <= b.start && o.end >= b.end && (o.start < b.start || o.end > b.end));
  const out = [];
  for (const group of copies) {
    const [first, ...rest] = group.filter((b) => !nested(b));
    for (const b of rest) {
      out.push({
        rule: RULES.copiedCode,
        file: b.file,
        line: b.line,
        message: `this function body (${b.size} tokens) is a copy of the one at ${first.file}:${first.line}`,
        fix: "keep the code in one module and import it from both places",
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- rules 2 and 5 outside code

const FORCE_FLAGS = /(?:^|\s)(--force|--legacy-peer-deps)(?=\s|=|$)/;

/** Rule 2 and 5 for a command line (package.json script or workflow `run:`). */
function checkCommand(file, line, command, add) {
  const force = command.match(FORCE_FLAGS);
  if (force) add(RULES.forcedInstall, line, `\`${force[1]}\` forces an install over the package rules`, "fix the package versions so a plain install works");
  if (/\bpatch-package\b/.test(command)) add(RULES.forcedInstall, line, "patch-package changes installed packages", "use a fixed version of the package, or the code in our own module");
  if (/--passWithNoTests\b/.test(command)) add(RULES.testsDontCount, line, "--passWithNoTests lets a run with no tests pass", "remove it: no tests found must be a failure");
  const retries = command.match(/--retries(?:=|\s+)(\d+)/);
  if (retries && Number(retries[1]) > 0) add(RULES.testsDontCount, line, "--retries re-runs failing tests until they pass", "find why the test fails sometimes and fix that");
}

/** The line of the first `"key"` in a JSON text, for messages. */
function jsonLine(text, key) {
  const at = text.indexOf(`"${key}"`);
  return at < 0 ? 1 : text.slice(0, at).split("\n").length;
}

/** Rules 2 and 5 for a package.json. */
export function checkPackageJson(relPath, text) {
  const file = toPosix(relPath);
  const out = [];
  const add = (rule, line, message, fix) => out.push({ rule, file, line, message, fix });
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    add(RULES.forcedInstall, 1, `package.json is not valid JSON (${error.message})`, "fix the JSON");
    return out;
  }
  for (const key of ["overrides", "resolutions"]) {
    if (pkg[key] !== undefined) add(RULES.forcedInstall, jsonLine(text, key), `npm \`${key}\` force other versions into packages`, "upgrade or replace the package that needs it");
  }
  if (pkg.pnpm?.overrides !== undefined || pkg.pnpm?.patchedDependencies !== undefined) {
    add(RULES.forcedInstall, jsonLine(text, "pnpm"), "pnpm overrides or patches change packages", "upgrade or replace the package that needs it");
  }
  for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (pkg[group]?.["patch-package"] !== undefined) add(RULES.forcedInstall, jsonLine(text, "patch-package"), "patch-package changes installed packages", "use a fixed version of the package, or the code in our own module");
  }
  for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
    if (typeof command === "string") checkCommand(file, jsonLine(text, name), command, add);
  }
  if (pkg.jest?.passWithNoTests !== undefined) add(RULES.testsDontCount, jsonLine(text, "passWithNoTests"), "passWithNoTests lets a run with no tests pass", "remove it: no tests found must be a failure");
  return out;
}

/** Rules 2 and 5 for a GitHub workflow or other YAML file (comments are left out). */
export function checkYaml(relPath, text) {
  const file = toPosix(relPath);
  const out = [];
  const add = (rule, line, message, fix) => out.push({ rule, file, line, message, fix });
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, "");
    const key = line.match(/^\s*(?:-\s+)?continue-on-error\s*:\s*(.*)$/);
    if (key && !/^(?:false|['"]false['"])?\s*$/.test(key[1])) {
      add(RULES.testsDontCount, i + 1, "continue-on-error lets a failing step look green", "remove it: a failing step must fail the job");
    }
    checkCommand(file, i + 1, line, add);
  });
  return out;
}

/** Rule 5 for an .npmrc. */
export function checkNpmrc(relPath, text) {
  const file = toPosix(relPath);
  const out = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = raw.replace(/[#;].*$/, "").match(/^\s*(force|legacy-peer-deps)\s*=\s*true\s*$/);
    if (m) out.push({ rule: RULES.forcedInstall, file, line: i + 1, message: `\`${m[1]}=true\` forces installs over the package rules`, fix: "remove it and fix the package versions" });
  });
  return out;
}

/** Rule 5 for a style sheet or an HTML file. */
export function checkStyles(relPath, text) {
  const file = toPosix(relPath);
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (IMPORTANT_FLAG.test(line)) out.push({ rule: RULES.forcedInstall, file, line: i + 1, message: "a style forces itself over others with the important flag", fix: "fix the selector or the order of the styles" });
  });
  return out;
}

// ---------------------------------------------------------------- the whole repo

/** Puts every file and folder under `dir` into the two lists, installed and built folders left out. */
export function walk(root, dir, files, dirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      dirs.push(toPosix(relative(root, full)));
      walk(root, full, files, dirs);
    } else if (entry.isFile()) {
      files.push(toPosix(relative(root, full)));
    }
  }
}

/** Every patchwork violation in the repo at `root`, sorted by file and line. */
export function checkRepo(root) {
  const files = [];
  const dirs = [];
  walk(root, root, files, dirs);
  const violations = [];
  for (const d of dirs) {
    if (basename(d) === "patches") {
      violations.push({ rule: RULES.forcedInstall, file: d, line: 1, message: "a patches/ folder changes installed packages", fix: "use a fixed version of the package, or the code in our own module" });
    }
  }
  const parser = createParser(root);
  const bodies = [];
  try {
    for (const file of files) {
      const ext = extname(file);
      const name = basename(file);
      if (!CODE_EXT.has(ext) && name !== "package.json" && name !== ".npmrc" && !YAML_EXT.has(ext) && !STYLE_EXT.has(ext)) continue;
      const text = readFileSync(join(root, file), "utf8");
      if (CODE_EXT.has(ext)) {
        const retained = parser.parse(join(root, file), text);
        const result = checkSourceFile(file, text, retained.sourceFile);
        retained.dispose();
        violations.push(...result.violations);
        bodies.push(...result.bodies);
      } else if (name === "package.json") violations.push(...checkPackageJson(file, text));
      else if (name === ".npmrc") violations.push(...checkNpmrc(file, text));
      else if (YAML_EXT.has(ext)) violations.push(...checkYaml(file, text));
      else violations.push(...checkStyles(file, text));
    }
  } finally {
    parser.close();
  }
  violations.push(...findCopies(bodies));
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** One problem as text: where, which rule, why, and how to fix it. */
export function format(v) {
  return `${v.file}:${v.line}  [${v.rule}] ${v.message}\n    fix: ${v.fix}`;
}

/**
 * The command line of a check: reads --root (default: the current folder), prints what `check`
 * finds there, and returns the exit code (0 fine, 1 problems, 2 no such folder).
 */
export function runCheck(args, { command, title, rule, check }) {
  const at = args.indexOf("--root");
  const root = at >= 0 && args[at + 1] ? resolve(args[at + 1]) : process.cwd();
  if (!existsSync(root)) {
    console.error(`${command}: no folder ${root}`);
    return 2;
  }
  const started = performance.now();
  const violations = check(root);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (violations.length) {
    console.error(`${title} failed: ${violations.length} problem(s). ${rule}\n`);
    for (const v of violations) console.error(format(v));
    return 1;
  }
  console.log(`${title} passed (${seconds} s).`);
  return 0;
}

/** The command line of the patchwork check. */
export function main(args) {
  return runCheck(args, { command: "patch-check", title: "Patchwork check", rule: "Patchwork is not allowed (no exception list).", check: checkRepo });
}
