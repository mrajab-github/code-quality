// Tests of the comment check: every rule has an example that must fail and one that must pass.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createParser } from "./check.mjs";
import { checkComments, checkProject, checkSqlOpening, COMMENT_RULES } from "./comments.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const parser = createParser(ROOT);
after(() => parser.close());

const TOP = "// What the shop sells, for the server.\n\n";

/** What the check finds in `text`, read as the file `path`: [rule, line] of each problem. */
function found(text, path = "blocks/shop/shop.ts") {
  const retained = parser.parse(join(ROOT, path), text);
  try {
    return checkComments(path, text, retained.sourceFile).map((v) => [v.rule, v.line]);
  } finally {
    retained.dispose();
  }
}

describe("no-opening-comment", () => {
  const missing = [[COMMENT_RULES.noOpening, 1]];
  test("bad: no comment, one that comes later, one for a tool, one that says nothing", () => {
    assert.deepEqual(found("const a = 1;\n"), missing);
    assert.deepEqual(found("import x from 'x';\n// What this file is for.\n"), missing);
    assert.deepEqual(found("// @vitest-environment jsdom\nconst a = 1;\n"), missing);
    assert.deepEqual(found("/// <reference types=\"expo/types\" />\nconst a = 1;\n"), missing);
    assert.deepEqual(found("// shop\nconst a = 1;\n"), missing);
  });
  test("bad: a comment inside a string is no comment", () => {
    assert.deepEqual(found('const a = "// what this file is for";\n'), missing);
  });
  test("good: line and block comments, after a shebang, after a tool's line, in a test file", () => {
    assert.deepEqual(found(`${TOP}const a = 1;\n`), []);
    assert.deepEqual(found("/* What the shop sells. */\nconst a = 1;\n"), []);
    assert.deepEqual(found("#!/usr/bin/env node\n// Starts the shop's server.\nconst a = 1;\n", "tools/run.mjs"), []);
    assert.deepEqual(found("// @vitest-environment jsdom\n// Tests of the shop's page.\nconst a = 1;\n", "blocks/shop/tests/a.test.ts"), []);
    assert.deepEqual(found(""), []);
  });
  test("SQL files open with a comment too", () => {
    assert.equal(checkSqlOpening("db/1.sql", "create table a ();\n").length, 1);
    assert.deepEqual(checkSqlOpening("db/1.sql", "\n-- The shop's tables.\ncreate table a ();\n"), []);
  });
});

describe("unexplained-export", () => {
  const at = (...lines) => lines.map((l) => [COMMENT_RULES.unexplained, l]);
  test("bad: functions, constants, types, classes and components without a comment", () => {
    assert.deepEqual(found(`${TOP}export function a() {}\n\nexport const b = 1;\n\nexport type C = string;\n\nexport interface D {}\n\nexport class E {}\n`), at(3, 5, 7, 9, 11));
    assert.deepEqual(found(`${TOP}export function A() { return <b />; }\n\nexport const B = 1;\n`, "blocks/shop/A.tsx"), at(3, 5));
  });
  test("bad: an empty line ends the group, and a comment far above does not count", () => {
    assert.deepEqual(found(`${TOP}/** The prices in cents. */\nexport const a = 1;\n\nexport const b = 2;\n`), at(6));
    assert.deepEqual(found(`${TOP}// About something else entirely.\n\nexport const a = 1;\n\nexport const b = 2;\n`), at(5, 7));
  });
  test("bad: the forms of one function are one problem", () => {
    assert.deepEqual(found(`${TOP}export function a(x: 1): 1;\nexport function a(x: 2): 2;\nexport function a(x: number) { return x; }\n\nexport const b = 2;\n`), at(3, 7));
  });
  test("good: above it, at the end of its line, and one comment for a group", () => {
    assert.deepEqual(found(`${TOP}/** The price in cents. */\nexport const a = 1;\n\nexport const b = 2; // the most a child may hold\n`), []);
    assert.deepEqual(found(`${TOP}// The sizes of the page, in points.\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n`), []);
  });
  test("good: names passed on, props of an explained component, the only export, not exported", () => {
    assert.deepEqual(found(`${TOP}export { a } from "./a";\nexport type { B } from "./b";\n`), []);
    assert.deepEqual(found(`${TOP}export interface CardProps {}\n\n/** One thing in the shop's list. */\nexport function Card() {}\n`), []);
    assert.deepEqual(found(`${TOP}import x from "x";\n\nexport function a() {}\n`), []);
    assert.deepEqual(found(`${TOP}const a = 1;\n\nfunction b() {}\n`), []);
  });
  test("good: tests need no comment on what they export", () => {
    assert.deepEqual(found(`${TOP}export const a = 1;\n\nexport const b = 1;\n`, "blocks/shop/tests/help.ts"), []);
  });
});

describe("empty-comment", () => {
  test("bad: only the name again", () => {
    const text = `${TOP}/** The big button. */\nexport function BigButton() {}\n\n/** The price in cents. */\nexport const price = 1;\n`;
    assert.deepEqual(found(text), [[COMMENT_RULES.empty, 4]]);
  });
  test("good: one word more that says something", () => {
    assert.deepEqual(found(`${TOP}/** The big round button. */\nexport function BigButton() {}\n\n/** The price in cents. */\nexport const price = 1;\n`), []);
  });
});

describe("the command", () => {
  /** Runs `use` with a small project on disk, and removes it afterwards. */
  function withProject(files, use) {
    const root = mkdtempSync(join(tmpdir(), "comment-check-"));
    try {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      use(root, spawnSync(process.execPath, [join(ROOT, "comments-cli.mjs"), "--root", root], { encoding: "utf8" }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  test("bad: prints the file, the line, the rule and the fix", () => {
    withProject({ "a/b.ts": "export const a = 1;\n", "db/1.sql": "select 1;\n" }, (root, run) => {
      assert.equal(run.status, 1);
      assert.match(run.stderr, /a\/b\.ts:1 {2}\[no-opening-comment\] .*\n {4}fix: /);
      assert.match(run.stderr, /db\/1\.sql:1 {2}\[no-opening-comment\]/);
      assert.equal(checkProject(root).length, 3);
    });
  });
  test("good: a clear project passes; fixtures and node_modules are left out", () => {
    withProject({ "a/b.ts": `${TOP}export const a = 1;\n`, "a/fixtures/c.ts": "const a = 1;\n", "node_modules/x/i.js": "x();\n" }, (_root, run) => {
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /Comment check passed/);
    });
  });
  test("this project keeps the rule itself", () => {
    assert.deepEqual(checkProject(ROOT), []);
  });
});
