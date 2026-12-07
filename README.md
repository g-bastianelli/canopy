<p align="center">
  <img src="src-tauri/icons/icon.png" alt="Canopy logo" width="112" height="112">
</p>

# Canopy

A fast desktop git client built around one view of your whole repository: every
branch, every merge, on a graph you actually want to look at. No AI, no
account, no telemetry.

Built with Tauri 2, React 19 and Rust. Git operations run through the `git` you
already have installed, so your SSH keys, credentials and hooks just work.

## Development

Requirements: [proto](https://moonrepo.dev/proto) (installs Moon and Bun from
`.prototools`), [rustup](https://rustup.rs) and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
bun install
moon run canopy:dev
```

Run every check with `moon ci`. See [AGENTS.md](AGENTS.md) for conventions.
