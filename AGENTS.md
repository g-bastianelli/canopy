# Canopy — agent guide

Canonical instructions for Claude Code and Codex. `CLAUDE.md` is a relative
symlink to this file: edit this one only.

## Project

Canopy is a macOS desktop git client built around one unified, good-looking
view of the whole branch graph. It exists to replace GitKraken without its
bloat. Read `PRODUCT.md` for users, scope and principles before any feature
work. Design decisions live in `DESIGN.md`, feature specs in `docs/acid-prophet/specs/`.

## Non-negotiables

- **No AI features, no telemetry, no account.** The only network traffic is
  `git` talking to remotes, the GitHub pull request and author avatar lookup
  through `gh`, author avatar images from `avatars.githubusercontent.com` and
  `gravatar.com` (Gravatar receives the SHA-256 of an author email GitHub
  checked without a match), the Paradev workspace lookup and deletion through
  `paradev`, and signed app update checks and downloads from GitHub Releases.
  Pull request pages open in the user's browser.
- **Git runs through the user's installed `git` CLI**, spawned from Rust with an
  argument array (`std::process::Command`), never a shell string. SSH agent,
  credential helpers, hooks and config then behave exactly as in the terminal.
  Adding libgit2 or gitoxide needs a spec that justifies it.
- **Never lose user work.** A command that discards commits or changes
  (`reset --hard`, `clean`, `restore --worktree`, `branch -D`, `push --force`,
  `push --delete`, `stash drop`) requires
  an explicit confirmation in the UI. Prefer `--force-with-lease` over
  `--force`.
- **Minimal Tauri surface.** Every capability permission and every Rust command
  has a stated reason. The CSP in `src-tauri/tauri.conf.json` stays strict.
- **Never block the UI on git.** Reference scale is notom-platform (about 2,700
  commits, 75 refs, 23 worktrees); larger repositories degrade gracefully.
  Measure before claiming a performance change.

## Working principles

1. **Surface assumptions.** If a request has several valid readings, list them
   and ask. Name what is unclear instead of guessing.
2. **Verify recent tech.** Check the official docs for Tauri 2, Effect UI,
   Vite 8, TypeScript 7, Moon 2, Bun and Oxlint before relying on an API, flag
   or config key. Stable fundamentals (git, POSIX, HTTP) need no re-check.
   For Effect, read `node_modules/effect/AGENTS.md` and the guides under
   `node_modules/effect/ai-docs/src/90_ui/` first: they match the installed
   version, while `effect/ui` is too recent and unstable for memory or online
   docs to be trusted.
3. **Simplicity first.** Minimum code that solves the problem. No speculative
   options, no abstraction for a single use.
4. **Surgical changes.** Touch only what the task needs. Mention unrelated
   issues instead of fixing them in the same change.
5. **Goal-driven.** Turn a task into checks that prove it works, then make them
   pass.
6. **Probe before declaring something unavailable.** A negative claim needs a
   command whose output shows it.

## Stack and layout

| Path                  | Content                                                    |
| --------------------- | ---------------------------------------------------------- |
| `src/`                | Effect UI + TypeScript 7 frontend, bundled by Vite 8       |
| `src-tauri/`          | Rust backend (edition 2024) and Tauri 2 configuration      |
| `.prototools`         | Pinned Moon and Bun versions, installed by proto           |
| `rust-toolchain.toml` | Pinned Rust toolchain with clippy and rustfmt              |
| `moon.yml`            | Every task: dev, build, lint, typecheck, test, Rust checks |
| `oxlint.config.ts`    | Lint rules, including `oxlint-plugin-code-rules`           |

## Commands

```sh
bun install                        # also installs the lefthook git hooks
moon run canopy:dev                # run the app with hot reload
moon run canopy:demo-repo          # create a disposable Git fixture
moon run canopy:macos-smoke         # check the native macOS window
moon run canopy:update-e2e          # install a signed update end to end, locally
moon ci                            # every CI check on affected files
moon run canopy:lint canopy:typecheck canopy:test canopy:format canopy:knip
moon run canopy:rust-format canopy:rust-lint canopy:rust-test
moon run canopy:format-write       # format TS, JSON, YAML, Markdown
cargo fmt --manifest-path src-tauri/Cargo.toml   # format Rust
moon run canopy:bundle             # build the .app locally
```

Moon tasks call CLIs directly, never through `bun run` or `bunx`. After a
change, run the affected checks and state which ran and which did not.

## Code style

TypeScript:

- Named exports only; tool config files that require a default export are the
  exception. Top-level functions are `function` declarations; callbacks are
  arrows. Components are values built with `Html.component` from
  `effect/ui/html`.
- No `any`, `as` casts or non-null `!`. No `enum`: use string-literal unions or
  `as const` objects. Match unions exhaustively.
- Kebab-case file names, one responsibility per file, no `utils`/`helpers`
  catch-all modules. Tests sit next to the code they cover.
- Data returned by Rust commands crosses a trust boundary: wrap `invoke` in one
  module per command family and type the result there, once.
- Comments explain a non-obvious why in one or two lines, never what the code
  does.

Effect UI (`src/`):

- Follow the guides shipped with the installed version: naming in
  `90_ui/01_basics/20_naming.ts`, folder layout in
  `90_ui/02_composition/70_project-structure.ts`. File names stay kebab-case
  (`note-editor.ts`, not `NoteEditor.ts`).
- `init`, `update` and `view` are pure. I/O goes in a `Command.Service` or a
  query. A component provides its own domain Layers; `main.ts` provides
  platform Layers only.
- `canopy:typecheck` runs `effect-tsgo`: `tsc` plus Effect diagnostics,
  reported as `effect(<rule>)`. Fix the code they point at instead of lowering
  a severity in `tsconfig.json`. The compiler version named in `moon.yml`
  equals `typescript` in `package.json`; when `effect-tsgo` rejects it, bump
  `@effect/tsgo` first.

Rust:

- Clippy `pedantic` with warnings denied; `unsafe` is forbidden.
- Keep modules private by default and use the narrowest visibility needed.
  Start with concrete types and functions. Introduce a trait when callers
  need interchangeable behavior.
- Model distinct identifiers with newtypes (for example `RepositoryId`) and
  mutually exclusive states with enum variants carrying their own data. Match
  domain enums exhaustively. Borrow inputs such as `&Path` and `&[u8]` when a
  borrow suffices. Use `PathBuf` for owned paths and preserve Git's path bytes
  until an explicit conversion is needed for display or IPC.
- Use `let-else` for early exits and Rust 2024 let chains when they make a
  guard easier to read. Prefer `?` for propagation and use a `match` or a loop
  when it makes branching or state changes clearer than a chain of combinators.
- Return `Result` for recoverable failures and retain the original cause when
  adding context. Tauri commands return typed, serializable errors the UI can
  act on. No `unwrap`/`expect` outside startup.
- Keep Tauri commands focused on input handling, dispatch and IPC results.
  Keep Git operations callable from Rust tests and parse CLI output in pure
  functions. In async commands, use `tauri::async_runtime::spawn_blocking` for
  blocking process or filesystem work. Release repository registry guards
  before awaiting or running a subprocess. Serialize mutations with the
  per-repository operation lock.

## Testing

- Pure TypeScript logic (graph layout, parsers, state transitions): Vitest in
  the node environment, colocated `*.test.ts`. Components are tested the same
  way, with `Story` and `Scene` from `effect/ui/testing` and
  `effect/ui/html/testing`, which need no DOM. Tests that run an Effect use
  `it.effect` from `@effect/vitest`. No DOM test environment.
- Rust: unit tests next to the code. Git integration tests create throwaway
  repositories in a temp directory, never touch the user's repositories.
- A bug fix starts with a test that reproduces it.

## Commits and pull requests

- Conventional Commits, checked by lefthook:
  `<type>(<scope>): <subject>`, types `feat fix chore docs refactor test perf
  ci`, whole title at most 72 characters.
- One branch and one pull request per change, from `main`. CI must be green
  before merge.

## Language

All repository content is in English: code, comments, docs, commits, specs.
