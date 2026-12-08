<p align="center">
  <img src="src-tauri/icons/icon.png" alt="Canopy logo" width="112" height="112">
</p>

# Canopy

A fast desktop git client built around one view of your whole repository: every
branch, every merge, on a graph you actually want to look at. No AI, no
account, no telemetry.

Canopy requires macOS Ventura 13.3 or later. It is built with Tauri 2, Effect UI
and Rust. Git operations run through the `git` you already have installed, so
your SSH keys, credentials and hooks just work.

## Development

Requirements: [proto](https://moonrepo.dev/proto) (installs Moon and Bun from
`.prototools`), [rustup](https://rustup.rs) and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
bun install
moon run canopy:dev
```

Each worktree gets its own loopback dev server and app identity. Use
`moon run canopy:demo-repo` to create a disposable Git repository with a branch
and a merge. The command prints its path.

Run the macOS smoke test with `moon run canopy:macos-smoke`. It builds Canopy
with the test driver and checks the heading in the native window. CI uploads
failure diagnostics from `src-tauri/target/macos-smoke/artifacts/`.

Run every check with `moon ci`. In each PR, record the acceptance criteria
covered, the actual verification results, and any remaining manual checks.
See [AGENTS.md](AGENTS.md) for conventions.

## Release

Run the Release workflow from `main` or push a matching version tag on a
commit already in `main`. Review the ref when approving the `release`
environment. Configure the Apple signing and notarization secrets in that
environment for signed, notarized builds.
