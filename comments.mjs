// Comment check, used by every project: any person or AI must understand a file quickly.
// It proves that the comments are there. Whether they are true and clear stays with the reviewer.
//
//   1. no-opening-comment   a code or SQL file that does not open with a comment saying what it is for.
//   2. unexplained-export   something exported from shipped code without a comment of its own. One
//                           comment covers a group: the lines right under it, with no empty line between.
//   3. empty-comment        a comment on an export that only repeats its name ("The button" on Button).
//
// Not asked for: names passed on from another file, the props of an explained component in the same
// file, and the only export of a file whose opening comment already explains it.
// Files in a `fixtures/` folder are examples for other checks, often wrong on purpose: left out.
//
// Run in the project's folder:  comment-check [--root <dir>]   (exit 1 when any rule is broken)
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { SyntaxKind, LanguageVariant } from "typescript/ast";
import { CODE_EXT, createParser, isTestFile, runCheck, saysWhyText, tokenize, toPosix, walk, words } from "./check.mjs";

/** The names of the rules, as they are printed. */
export const COMMENT_RULES = {
  noOpening: "no-opening-comment",
  unexplained: "unexplained-export",
  empty: "empty-comment",
};

const DECLARATIONS = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.ClassDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.EnumDeclaration,
  SyntaxKind.VariableStatement,
  SyntaxKind.ExportAssignment,
]);

/** Words that add nothing to a name. */
const FILLER = new Set(["a", "an", "the", "of", "for", "this", "is", "are", "its", "component", "function", "type", "interface", "class", "constant", "const", "props"]);

/** Comments for tools (`@vitest-environment jsdom`, `/// <reference …>`, `eslint …`) explain nothing. */
const isForATool = (text) => /^\/\/\/\s*<|^(?:\/\/|\/\*+)\s*(?:@[\w-]+|eslint\b|global\b|#(?:region|__PURE__))/.test(text) && words(text).length < 6;
const explains = (comment) => !isForATool(comment.text) && saysWhyText(comment.text);

/** `playingChild` and `PlayingChild` as small words: playing, child. */
const nameWords = (name) => name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);

/** True when every word of the comment is a filler or a word of the name. */
function repeatsName(text, names) {
  const known = new Set(names.flatMap(nameWords).flatMap((w) => [w, `${w}s`]));
  const said = words(text).flatMap(nameWords);
  return said.length > 0 && said.every((w) => FILLER.has(w) || known.has(w));
}

/** The names a statement declares; `default` for one without a name. */
function namesOf(statement) {
  if (statement.kind !== SyntaxKind.VariableStatement) return [statement.name?.text ?? "default"];
  return statement.declarationList.declarations.map((d) => d.name.text ?? "default");
}

const isExported = (statement) =>
  DECLARATIONS.has(statement.kind) && (statement.kind === SyntaxKind.ExportAssignment || (statement.modifiers ?? []).some((m) => m.kind === SyntaxKind.ExportKeyword));

/** Rules 1 to 3 for one parsed code file. Returns the violations ({ rule, file, line, message, fix }). */
export function checkComments(relPath, text, sf) {
  const file = toPosix(relPath);
  const out = [];
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const add = (rule, line, message, fix) => out.push({ rule, file, line, message, fix });
  // A program's `#!` line is not code: blanked out, so every place in the text stays the same.
  const code = text.replace(/^#!.*/, (line) => " ".repeat(line.length));
  const { tokens, comments } = tokenize(sf, code, /x$/.test(extname(file)) ? LanguageVariant.JSX : LanguageVariant.Standard);
  if (tokens.length === 0 && comments.length === 0) return out; // an empty file has nothing to explain

  const firstToken = tokens[0]?.pos ?? Infinity;
  const opening = comments.filter((c) => c.pos < firstToken).some(explains);
  if (!opening) add(COMMENT_RULES.noOpening, 1, "the file does not open with a comment", "say in one to three lines what the file is for and where it belongs");
  if (isTestFile(file)) return out;

  const statements = [...sf.statements];
  const exported = statements.filter(isExported);
  /** The comments right above the statement at `index`: after the line of the statement before it, before its own first word. */
  const above = (index) => {
    const start = statements[index].getStart(sf);
    const before = index > 0 ? statements[index - 1].end : 0;
    return comments.filter((c) => c.pos >= before && c.end <= start && lineOf(c.pos) > (index > 0 ? lineOf(before) : 0) && lineOf(start) - lineOf(c.end) <= 1);
  };
  const explained = new Set();
  let groupEnd = -1; // the last line of the group that a comment covers; -1 when none does
  statements.forEach((statement, index) => {
    const line = lineOf(statement.getStart(sf));
    const own = [...above(index), ...comments.filter((c) => c.pos >= statement.end && lineOf(c.pos) === lineOf(statement.end))];
    const names = namesOf(statement);
    const covered = own.length > 0 || (groupEnd >= 0 && line === groupEnd + 1);
    groupEnd = covered ? lineOf(statement.end) : -1;
    if (!isExported(statement)) return;
    if (own.length > 0 && own.every((c) => repeatsName(c.text, names))) {
      add(COMMENT_RULES.empty, line, `the comment on \`${names[0]}\` only repeats its name`, "say what the name does not: what it is for, a rule, a unit, a limit");
      names.forEach((n) => explained.add(n));
    } else if (covered || (exported.length === 1 && opening)) {
      names.forEach((n) => explained.add(n));
    }
  });
  const told = new Set();
  for (const statement of exported) {
    const [name] = namesOf(statement);
    const component = name.endsWith("Props") ? name.slice(0, -"Props".length) : undefined;
    if (explained.has(name) || told.has(name) || (component && explained.has(component))) continue;
    told.add(name); // the other forms of the same function are one problem
    add(COMMENT_RULES.unexplained, lineOf(statement.getStart(sf)), `\`${name}\` is exported without a comment`, "say in a line above it what it is; one comment may cover a group with no empty lines between");
  }
  return out;
}

/** Rule 1 for a SQL file: its first written line is a comment. */
export function checkSqlOpening(relPath, text) {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (first === undefined || /^\s*(?:--|\/\*)/.test(first)) return [];
  return [{ rule: COMMENT_RULES.noOpening, file: toPosix(relPath), line: 1, message: "the file does not open with a comment", fix: "say in one to three lines what this change to the database is for" }];
}

/** Every missing or empty comment in the project at `root`, sorted by file and line. */
export function checkProject(root) {
  const files = [];
  walk(root, root, files, []);
  const violations = [];
  const parser = createParser(root);
  try {
    for (const file of files.filter((f) => !f.split("/").includes("fixtures"))) {
      const isCode = CODE_EXT.has(extname(file));
      if (!isCode && extname(file) !== ".sql") continue;
      const text = readFileSync(join(root, file), "utf8");
      if (!isCode) {
        violations.push(...checkSqlOpening(file, text));
        continue;
      }
      const retained = parser.parse(join(root, file), text);
      violations.push(...checkComments(file, text, retained.sourceFile));
      retained.dispose();
    }
  } finally {
    parser.close();
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** The command line of the comment check. */
export function main(args) {
  return runCheck(args, { command: "comment-check", title: "Comment check", rule: "All code has clear comments.", check: checkProject });
}
