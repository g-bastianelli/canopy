<h1 align="center">
  <img src="docs/assets/canopy-banner.svg" alt="Canopy" width="520">
</h1>

A fast desktop git client built around one view of your whole repository: every
branch, every merge, on a graph you actually want to look at. No AI, no
account, no telemetry.

Canopy requires macOS Tahoe 26.0 or later. It is built with Tauri 2, Effect UI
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
environment for signed, notarized builds. Without them, the bundle is ad-hoc
signed (`signingIdentity: "-"`): macOS blocks the first launch of a
downloaded copy until the user clicks Open Anyway in System Settings >
Privacy & Security. Updates installed by the app need no such step.

To enable signed in-app auto-updates (`Canopy > Check for Updates…` and silent
startup checks against GitHub Releases):

1. Generate a Tauri updater signing keypair once:
   `./node_modules/.bin/tauri signer generate -w ~/.tauri/canopy.key`
2. Paste the generated public key (`~/.tauri/canopy.key.pub`) into
   `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` and commit it.
3. Add `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if
   password-protected) to the GitHub `release` environment secrets so the
   Release workflow uploads the signed `.app.tar.gz`, `.sig` and
   `latest.json` assets to the draft release.
4. Publish that draft on GitHub as the latest release, without marking it as
   a pre-release. The updater reads only the latest release, which GitHub
   never assigns to a draft or a pre-release, so installed apps see the new
   version only after this step. Alpha and beta builds carry a semver
   pre-release version (`0.1.0-alpha.1`), which the updater orders correctly.
