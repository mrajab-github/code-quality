// Tests of the patchwork check: every rule has a bad example that must fail and a good one
// that must pass. The examples are strings, which the check never reads as code.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkNpmrc,
  checkPackageJson,
  checkRepo,
  checkSourceFile,
  checkStyles,
  checkYaml,
  createParser,
  findCopies,
  isTestFile,
  MIN_COPY_TOKENS,
  RULES,
} from "./check.mjs";

const CHECK = join(dirname(fileURLToPath(import.meta.url)), "cli.mjs");
const ROOT = dirname(fileURLToPath(import.meta.url));
const parser = createParser(ROOT);
after(() => parser.close());

/** Every violation of the code `text`, read as the file `path`. */
function code(path, text) {
  const retained = parser.parse(join(ROOT, path), text);
  try {
    return checkSourceFile(path, text, retained.sourceFile);
  } finally {
    retained.dispose();
  }
}

const rulesOf = (violations) => violations.map((v) => v.rule);
const SHIPPED = "blocks/shop/server/handler.ts";
const TEST = "blocks/shop/tests/handler.test.ts";

/** Asserts `text` breaks `rule` (once per entry of `lines`, on those lines) as file `path`. */
function bad(path, text, rule, lines = [1]) {
  const found = code(path, text).violations.filter((v) => v.rule === rule);
  assert.deepEqual(
    found.map((v) => v.line),
    lines,
    `expected ${rule} on line(s) ${lines.join(", ")} of:\n${text}\ngot: ${JSON.stringify(code(path, text).violations, null, 1)}`,
  );
  for (const v of found) {
    assert.equal(v.file, path);
    assert.ok(v.message.length > 0 && v.fix.length > 0, "every problem says why and how to fix it");
  }
}

/** Asserts `text` breaks no rule at all as file `path`. */
function good(path, text) {
  assert.deepEqual(code(path, text).violations, [], text);
}

describe("shipped code and test code", () => {
  test("test files, test folders and the shared test helpers are test code", () => {
    for (const p of [
      "apps/customer/src/App.test.tsx",
      "blocks/example/tests/speed.test.ts",
      "blocks/example/tests/helpers.ts",
      "apps/customer/e2e/home.screen.ts",
      "tracker/worker.test.mjs",
      "tools/screen-tests/test.ts",
      "tools/screen-tests/fixtures/bad/playwright.config.ts",
      "packages/testing/budgets.ts",
      "apps\\customer\\src\\App.spec.tsx",
    ]) {
      assert.equal(isTestFile(p), true, p);
    }
  });

  test("everything else is shipped code", () => {
    for (const p of ["apps/customer/src/App.tsx", "blocks/core/index.ts", "tracker/worker.js", "tools/arch-check/check.mjs", "packages/ui/index.ts", "playwright.config.ts"]) {
      assert.equal(isTestFile(p), false, p);
    }
  });
});

describe("rule 1: type checks switched off", () => {
  test("bad: ts-ignore, ts-nocheck and eslint-disable comments, even in tests", () => {
    bad(TEST, "// @ts-ignore\nconst n: number = 'a';\n", RULES.typeChecksOff);
    bad(TEST, "// @ts-nocheck\nexport {};\n", RULES.typeChecksOff);
    bad(SHIPPED, "/* eslint-disable */\nexport {};\n", RULES.typeChecksOff);
    bad(TEST, "export const a = 1;\n// eslint-disable-next-line no-console\nconsole.log(a);\n", RULES.typeChecksOff, [2]);
  });

  test("bad: any, as unknown as and ts-expect-error in shipped code", () => {
    bad(SHIPPED, "export const a: any = 1;\n", RULES.typeChecksOff);
    bad(SHIPPED, "export function f(x: Array<any>) { return x; }\n", RULES.typeChecksOff);
    bad(SHIPPED, "declare const x: string;\nexport const n = x as unknown as number;\n", RULES.typeChecksOff, [2]);
    bad(SHIPPED, "declare const x: string;\nexport const n = <number>(<unknown>x);\n", RULES.typeChecksOff, [2]);
    bad(SHIPPED, "// @ts-expect-error wrong on purpose\nexport const n: number = 'a';\n", RULES.typeChecksOff);
  });

  test("good: tests may use any, as unknown as and ts-expect-error", () => {
    good(TEST, "declare const x: string;\nexport const a: any = x as unknown as number;\n// @ts-expect-error a string is not a number\nexport const n: number = 'a';\n");
  });

  test("good: the same words in strings, and real types, in shipped code", () => {
    good(SHIPPED, 'export const s = "@ts-ignore eslint-disable any as unknown as";\nexport const u: unknown = 1;\nexport const n = (u as number) + 1;\n');
    good(SHIPPED, "export const t = `// @ts-nocheck ${1}`;\nexport const r = /eslint-disable/;\n");
  });
});

describe("rule 2: tests that don't count", () => {
  test("bad: only, skip, todo, fixme and their shortcuts", () => {
    bad(TEST, 'test.only("a", () => {});\n', RULES.testsDontCount);
    bad(TEST, 'describe.only("a", () => {});\n', RULES.testsDontCount);
    bad(TEST, 'test.describe.only("a", () => {});\n', RULES.testsDontCount);
    bad(TEST, 'it.skip("a", () => {});\n', RULES.testsDontCount);
    bad(TEST, 'test.todo("a");\n', RULES.testsDontCount);
    bad(TEST, 'test.fixme("a", () => {});\n', RULES.testsDontCount);
    bad(TEST, 'test("a", () => {\n  test.skip();\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", ({ isMobile }) => {\n  test.skip(!isMobile);\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", ({ isMobile }) => {\n  test.skip(!isMobile, "");\n});\n', RULES.testsDontCount, [2]);
    // A constant "condition" skips the test every time (Checker, PR #41).
    bad(TEST, 'test("a", () => {\n  test.skip(true, "later on we will fix it");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(false, "never skipped at all here");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(1, "one is always true");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(1 === 1, "one is always one");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(!0, "not zero is true");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip("x" !== "", "strings never change here");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(undefined === undefined, "undefined is fixed too");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip((true as boolean), "a type does not change it");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", () => {\n  test.skip(`${1}` === "1", "a template of constants");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test.describe("a", () => {\n  test.skip(({ browserName }) => true, "the parameter is not read");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test.describe("a", () => {\n  test.fixme(() => { return 1 > 0; }, "a callback with fixed values");\n});\n', RULES.testsDontCount, [2]);
    // A reason must say why, like a comment in an empty catch: three words or more.
    bad(TEST, 'test("a", ({ isMobile }) => {\n  test.skip(!isMobile, "later");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'test("a", ({ isMobile }) => {\n  test.skip(isMobile, "x");\n});\n', RULES.testsDontCount, [2]);
    bad(TEST, 'xit("a", () => {});\n', RULES.testsDontCount);
    bad(SHIPPED, "export const focus = test.only;\n", RULES.testsDontCount);
  });

  test("good: a skip with a condition and a written reason, and other `.only`s", () => {
    good(TEST, 'test("a", ({ isMobile }) => {\n  test.skip(!isMobile, "a laptop screen does not turn");\n});\n');
    good(TEST, 'test("a", ({ browserName }) => {\n  test.fixme(browserName === "webkit", "WebKit has no CPU slowdown");\n});\n');
    good(TEST, 'test.describe("a", () => {\n  test.skip(({ browserName }) => browserName !== "chromium", "only Chromium slows down");\n});\n');
    good(TEST, 'test("a", () => {\n  test.skip(!process.env.CI, "needs the CI machine");\n});\n');
    good(TEST, 'declare const list: { only: number };\nexport const n = list.only;\nexport const s = "test.only( it.skip(";\n');
  });

  test("bad: retries above 0 in test settings, and retryTimes", () => {
    bad("playwright.config.ts", "export default { retries: 2 };\n", RULES.testsDontCount);
    bad("playwright.config.ts", "declare const ci: boolean;\nexport default { retries: ci ? 2 : 0 };\n", RULES.testsDontCount, [2]);
    bad("apps/dashboard/vite.config.ts", "export default { test: { retry: 1 } };\n", RULES.testsDontCount);
    bad(TEST, 'test.describe.configure({ retries: 1 });\n', RULES.testsDontCount);
    bad(TEST, "jest.retryTimes(3);\n", RULES.testsDontCount);
  });

  test("good: retries 0, and a retry setting of shipped code", () => {
    good("playwright.config.ts", "export default { retries: 0 };\n");
    good(SHIPPED, "export const fetchOptions = { retries: 3 };\n");
  });

  test("bad: passWithNoTests in code, scripts and package.json", () => {
    bad("vitest.config.ts", "export default { test: { passWithNoTests: true } };\n", RULES.testsDontCount);
    assert.deepEqual(rulesOf(checkPackageJson("package.json", JSON.stringify({ scripts: { test: "jest --passWithNoTests" } }))), [RULES.testsDontCount]);
    assert.deepEqual(rulesOf(checkPackageJson("package.json", '{ "jest": { "passWithNoTests": true } }')), [RULES.testsDontCount]);
    assert.deepEqual(rulesOf(checkPackageJson("package.json", JSON.stringify({ scripts: { e2e: "playwright test --retries=2" } }))), [RULES.testsDontCount]);
  });

  test("good: plain test scripts", () => {
    assert.deepEqual(checkPackageJson("package.json", JSON.stringify({ scripts: { test: "jest --forceExit", e2e: "playwright test --retries=0" } })), []);
  });

  test("bad: continue-on-error in a workflow", () => {
    const v = checkYaml(".github/workflows/x.yml", "jobs:\n  t:\n    steps:\n      - run: npm test\n        continue-on-error: true\n");
    assert.deepEqual(v.map((x) => [x.rule, x.line]), [[RULES.testsDontCount, 5]]);
    assert.equal(checkYaml("x.yml", "jobs:\n  t:\n    continue-on-error: ${{ matrix.experimental }}\n").length, 1);
  });

  test("good: continue-on-error false, or only in a YAML comment", () => {
    assert.deepEqual(checkYaml("x.yml", "steps:\n  - run: npm test\n    continue-on-error: false\n    # continue-on-error: true\n"), []);
  });
});

describe("rule 3: swallowed errors", () => {
  test("bad: an empty catch in shipped code", () => {
    bad(SHIPPED, "declare function f(): void;\ntry {\n  f();\n} catch {}\n", RULES.swallowedError, [4]);
    bad(SHIPPED, "declare function f(): void;\ntry { f(); } catch (e) {\n}\n", RULES.swallowedError, [2]);
    bad(SHIPPED, "declare function f(): void;\ntry { f(); } catch { /* ok */ }\n", RULES.swallowedError, [2]);
  });

  test("bad: .catch(() => {}) and handlers that do nothing", () => {
    bad(SHIPPED, "declare const p: Promise<void>;\np.catch(() => {});\n", RULES.swallowedError, [2]);
    bad(SHIPPED, "declare const p: Promise<void>;\np.catch(function () {});\n", RULES.swallowedError, [2]);
    bad(SHIPPED, "declare const p: Promise<void>;\np.catch(() => undefined);\n", RULES.swallowedError, [2]);
    bad(SHIPPED, "declare const p: Promise<void>;\np.then(() => 1, () => {});\n", RULES.swallowedError, [2]);
  });

  test("good: handled errors, and a comment that says why nothing has to happen", () => {
    good(SHIPPED, "declare function f(): void;\ntry { f(); } catch (e) { console.error(e); }\n");
    good(SHIPPED, "declare function f(): void;\ntry { f(); } catch {\n  // the file may already be gone, and that is what we want\n}\n");
    good(SHIPPED, "declare const p: Promise<void>;\np.catch((e) => console.error(e));\np.catch(() => {\n  /* a closed tab needs no answer */\n});\n");
  });

  test("good: tests may leave a catch empty", () => {
    good(TEST, "declare function f(): void;\ntry { f(); } catch {}\n");
  });
});

describe("rule 4: left for later", () => {
  test("bad: every left-for-later word in a comment of shipped code", () => {
    for (const comment of ["// TODO: add the cache", "// FIXME", "/* HACK around the bug */", "// XXX", "// workaround for the SDK", "// quick fix until the API is ready", "// todo: later"]) {
      bad(SHIPPED, `${comment}\nexport const a = 1;\n`, RULES.leftForLater);
    }
  });

  test("good: the words in strings, in plain prose, and in tests", () => {
    good(SHIPPED, '// the todo list screen\nexport const s = "TODO FIXME HACK XXX workaround";\n');
    good(TEST, "// TODO: a test may note what it does not cover yet\nexport const a = 1;\n");
  });
});

describe("rule 5: forced installs and changed packages", () => {
  test("bad: overrides, resolutions, patch-package, --force, --legacy-peer-deps in package.json", () => {
    const bads = [
      { overrides: { foo: "1.0.0" } },
      { resolutions: { foo: "1.0.0" } },
      { pnpm: { overrides: { foo: "1.0.0" } } },
      { devDependencies: { "patch-package": "^8.0.0" } },
      { scripts: { postinstall: "patch-package" } },
      { scripts: { setup: "npm ci --force" } },
      { scripts: { setup: "npm install --legacy-peer-deps" } },
    ];
    for (const pkg of bads) assert.deepEqual(rulesOf(checkPackageJson("package.json", JSON.stringify(pkg, null, 2))), [RULES.forcedInstall], JSON.stringify(pkg));
  });

  test("good: a plain package.json", () => {
    assert.deepEqual(checkPackageJson("package.json", JSON.stringify({ name: "a", scripts: { setup: "npm ci" }, devDependencies: { vitest: "^5.0.0" } })), []);
  });

  test("bad: forced installs in a workflow or .npmrc", () => {
    assert.deepEqual(rulesOf(checkYaml("x.yml", "steps:\n  - run: npm ci --legacy-peer-deps\n")), [RULES.forcedInstall]);
    assert.deepEqual(rulesOf(checkNpmrc(".npmrc", "legacy-peer-deps=true\n")), [RULES.forcedInstall]);
    assert.deepEqual(rulesOf(checkNpmrc(".npmrc", "force = true\n")), [RULES.forcedInstall]);
  });

  test("good: a plain workflow and .npmrc", () => {
    assert.deepEqual(checkYaml("x.yml", "steps:\n  - run: npm ci\n"), []);
    assert.deepEqual(checkNpmrc(".npmrc", "save-exact=true\n# legacy-peer-deps=true\n"), []);
  });

  test("bad: !important in style sheets, HTML and inline styles of shipped code", () => {
    assert.deepEqual(rulesOf(checkStyles("a.css", "p {\n  color: red !important;\n}\n")), [RULES.forcedInstall]);
    assert.equal(checkStyles("a.html", '<p style="color: red ! important">x</p>')[0]?.line, 1);
    bad(SHIPPED, 'export const css = "p { color: red !important }";\n', RULES.forcedInstall);
    bad(SHIPPED, "export const page = `<style>p { color: red !important }</style>${1}`;\n", RULES.forcedInstall);
  });

  test("good: styles without !important", () => {
    assert.deepEqual(checkStyles("a.css", "p { color: red; }\n/* important: keep the contrast */\n"), []);
    good(SHIPPED, 'export const css = "p { color: red }";\n');
  });
});

describe("rule 6: copied code", () => {
  // About 50 tokens; the copy uses other names, which does not hide it.
  const ORIGINAL = `export function total(items: { price: number; count: number }[]) {
  let sum = 0;
  for (const item of items) {
    if (item.count > 0) sum += item.price * item.count;
  }
  return Math.round(sum * 100) / 100;
}
`;
  const COPY = ORIGINAL.replace("total", "basketTotal").replaceAll("items", "lines").replaceAll("item", "line").replaceAll("sum", "acc");
  const bodiesOf = (path, text) => code(path, text).bodies;

  test("bad: the same function body in two files, names ignored", () => {
    const v = findCopies([...bodiesOf("blocks/a/x.ts", ORIGINAL), ...bodiesOf("blocks/b/y.ts", `// another file\n${COPY}`)]);
    assert.deepEqual(
      v.map((x) => [x.rule, x.file, x.line]),
      [[RULES.copiedCode, "blocks/b/y.ts", 2]],
    );
    assert.match(v[0].message, /copy of the one at blocks\/a\/x\.ts:1/);
  });

  test("bad: the same body twice in one file, including in tests", () => {
    const text = `${ORIGINAL}\n${COPY}`;
    assert.deepEqual(rulesOf(findCopies(bodiesOf(TEST, text))), [RULES.copiedCode]);
  });

  test("bad: a copied function is reported once, not once more for each function inside it", () => {
    const outer = `export function outer(rows: number[]) {\n  const inner = (list: number[]) => {\n    let s = 0;\n    for (const n of list) if (n > 0) s += n * 2 + 1;\n    for (const n of list) if (n < 0) s -= n * 2 - 1;\n    return Math.round(s * 100) / 100 + list.length * 3;\n  };\n  return inner(rows) + inner(rows.map((r) => r * 2)) + rows.length;\n}\n`;
    const v = findCopies([...bodiesOf("blocks/a/x.ts", outer), ...bodiesOf("blocks/b/y.ts", outer.replace("outer", "other"))]);
    assert.equal(v.length, 1);
  });

  test("good: different bodies, and short bodies that happen to match", () => {
    const other = ORIGINAL.replace("item.count > 0", "item.count >= 2").replace("* 100) / 100", "* 10) / 10");
    assert.deepEqual(findCopies([...bodiesOf("blocks/a/x.ts", ORIGINAL), ...bodiesOf("blocks/b/y.ts", other)]), []);
    const short = "export function one(a: number) {\n  return a + 1;\n}\n";
    assert.deepEqual(findCopies([...bodiesOf("blocks/a/x.ts", short), ...bodiesOf("blocks/b/y.ts", short.replace("one", "two"))]), []);
  });

  test("good: the same text inside two strings is not code", () => {
    const text = `export const a = ${JSON.stringify(ORIGINAL)};\nexport const b = ${JSON.stringify(ORIGINAL)};\n`;
    assert.deepEqual(findCopies(bodiesOf(SHIPPED, text)), []);
  });

  test("a body needs MIN_COPY_TOKENS (40) tokens to count", () => {
    assert.equal(MIN_COPY_TOKENS, 40);
    const [body] = bodiesOf(SHIPPED, ORIGINAL);
    assert.ok(body && body.size >= 40 && body.size < 70, `ORIGINAL has ${body?.size} tokens`);
  });
});

describe("the whole repo", () => {
  /** A throwaway repo with `files` ({ path: text }). */
  function repo(files) {
    const root = mkdtempSync(join(tmpdir(), "patch-check-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  test("bad: a patches/ folder, with file, line, reason and fix on the command line", () => {
    const root = repo({ "patches/foo+1.0.0.patch": "diff", "blocks/a/index.ts": "export const a: any = 1;\n", "package.json": "{}" });
    try {
      assert.deepEqual(
        checkRepo(root).map((v) => [v.file, v.line, v.rule]),
        [
          ["blocks/a/index.ts", 1, RULES.typeChecksOff],
          ["patches", 1, RULES.forcedInstall],
        ],
      );
      const r = spawnSync(process.execPath, [CHECK, "--root", root], { encoding: "utf8" });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /blocks\/a\/index\.ts:1 {2}\[type-checks-off\] the `any` type switches type checks off\n {4}fix: /);
      assert.match(r.stderr, /patches:1 {2}\[forced-install\] a patches\/ folder changes installed packages/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("good: a clean repo passes, and node_modules is never read", () => {
    const root = repo({ "blocks/a/index.ts": "export const a = 1;\n", "node_modules/x/patches/a.patch": "", "node_modules/x/index.js": "// TODO\nexport const a = 1;\n" });
    try {
      assert.deepEqual(checkRepo(root), []);
      const r = spawnSync(process.execPath, [CHECK, "--root", root], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Patchwork check passed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without --root it checks the folder it is started in", () => {
    const root = repo({ "blocks/a/index.ts": "export const a: any = 1;\n" });
    try {
      const r = spawnSync(process.execPath, [CHECK], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /blocks\/a\/index\.ts:1/);
      assert.equal(spawnSync(process.execPath, [CHECK, "--root", join(root, "nowhere")]).status, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("this repo has no patchwork, checked in a few seconds", () => {
    const started = performance.now();
    const found = checkRepo(ROOT);
    const ms = performance.now() - started;
    assert.deepEqual(found, []);
    assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
  });
});
