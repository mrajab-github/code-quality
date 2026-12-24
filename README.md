# code-quality

Two checks, used by every project:

- **No patchwork** (`patch-check`). Patchwork makes an app slower and hard to grow, so it is a red light.
- **Clear comments** (`comment-check`), so that any person or AI understands a file quickly.

This project holds nothing about any app. Rules that belong to one app stay in that app.

## Use it

In the project's `package.json`, pinned to one commit:

```json
"devDependencies": { "code-quality": "github:mrajab-github/code-quality#<full commit hash>" },
"scripts": { "check:patchwork": "patch-check", "check:comments": "comment-check" }
```

A change here reaches a project only when that project moves to the new commit, in a pull request of its own.

## The patchwork rules

There is **no exception list**: fix the code. Each problem is printed as `file:line  [rule] reason` with a `fix:` line.

| Rule | Fails on | Where |
|---|---|---|
| `type-checks-off` | `@ts-ignore`, `@ts-nocheck`, `eslint-disable…` comments | everywhere |
| | the `any` type, `as unknown as` (also `<T><unknown>x`), `@ts-expect-error` | shipped code |
| `tests-dont-count` | `test/it/describe(.describe).only/.skip/.todo/.fixme`, `xit`, `fit`… — a `skip`/`fixme` with a condition that can change (it reads a name; `true`, `1 === 1` or `undefined` do not count) and a reason of three words or more, e.g. `test.skip(!isMobile, "a laptop screen does not turn")`, is fine | everywhere |
| | `retries`/`retry` other than `0`, `jest.retryTimes(n)` | tests and test configs |
| | `passWithNoTests` (code, package.json, scripts); `--retries=N`; `continue-on-error` (unless `false`) in YAML | everywhere |
| `swallowed-error` | an empty `catch`, `.catch(() => {})`, `.catch(() => undefined)`, `.then(ok, () => {})` — unless a comment of 3 words or more inside says why nothing has to happen | shipped code |
| `left-for-later` | `TODO`, `FIXME`, `HACK`, `XXX`, `todo:`, `workaround`, `quick fix` in comments | shipped code |
| `forced-install` | npm `overrides`, `resolutions`, pnpm overrides/patches, `patch-package`, `--force`, `--legacy-peer-deps` (package.json scripts, workflow `run:` lines, `.npmrc`), a `patches/` folder | everywhere |
| | `!important` in CSS, HTML and string literals (inline styles) | style files, shipped code |
| `copied-code` | the same function body (all names replaced) of 40 tokens or more in two places; only the outermost copy is reported | everywhere |

**Test code** = `*.test.*`, `*.spec.*`, `*.screen.*`, files named `test.ts`, and the folders `tests/`, `testing/`, `__tests__/`, `e2e/` and `fixtures/`. Everything else, tools included, is shipped code.

Code is read with the TypeScript parser that this package brings along, so it works whatever version a project uses, on Windows, Mac and Linux.

## The comment rules

| Rule | Fails on | Where |
|---|---|---|
| `no-opening-comment` | a file that does not open with a comment of three words or more saying what it is for | code and SQL files |
| `unexplained-export` | something exported without a comment above it or at the end of its line; one comment covers a group with no empty lines between | shipped code |
| `empty-comment` | a comment that only repeats the name ("The button" on `Button`) | shipped code |

Not asked for: names passed on from another file, the props of an explained component, the only export of a file with an opening comment. `fixtures/` folders are left out. The check proves that a comment is there; whether it is true and clear stays with the reviewer.

`npm test` has a bad and a good example for every rule, and checks this project too.
