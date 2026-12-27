# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The primary user is the author: a developer who works all day across several
repositories and switches between them constantly. A typical repository is a
TypeScript and Rust monorepo where many branches exist at once, created by the
author, by Renovate and by coding agents. Each agent works in its own git
worktree, created by Paradev.

The job: see the state of the whole repository at a glance, then act on it
(switch branch, commit, sync, merge or rebase) without leaving that view.

Other developers are a later audience. Canopy is meant to be open-sourced once
it serves the author well. No feature is built for them before that.

## Product Purpose

Canopy replaces GitKraken for daily work. GitKraken is a paid subscription and
keeps adding features the author does not use, AI features in particular, which
make it heavier. What the author values in it is one unified view of the
repository: every branch, local and remote, on a graph that is pleasant to look
at.

Success means GitKraken is uninstalled and Canopy is the git client opened every
day.

## Positioning

A git client with a graph as good as GitKraken's, and nothing else:

- no AI, no account, no subscription, no telemetry;
- a light Tauri app instead of an Electron one;
- git runs through the user's own `git` CLI, so SSH keys, credential helpers,
  hooks and config behave exactly as in the terminal;
- built for repositories where agents work in parallel: worktrees are part of
  the graph, not an afterthought.

## Operating Context

- **macOS only.** Canopy is a desktop app (Tauri 2). It follows macOS desktop
  conventions: menu bar, standard keyboard shortcuts, native window behavior.
- Used all day next to an editor, a terminal and Paradev.
- Several repositories are open at once, one tab per repository. Its
  worktrees switch inside that tab: opening a worktree never adds a tab.
- Reference scale: the author's main repository, notom-platform, has about
  2,700 commits, 31 local branches, 43 remote refs and 23 worktrees. Canopy must
  stay fluid at that size. Larger repositories must degrade gracefully, never
  freeze the UI.
- Work flows through GitHub pull requests that are squash-merged: in the last
  500 commits of notom-platform there is one merge commit. The graph is mostly
  a straight trunk with many short-lived branch tips.

## Capabilities and Constraints

In scope:

1. **Graph** of every ref (local and remote branches, tags, `HEAD`, worktrees)
   with the detail of a selected commit.
2. **Branches**: checkout, create, delete (local and remote).
3. **Working copy**: stage and unstage by file and by line, commit, amend the
   last commit, discard changes, stash (create, apply, pop, drop).
4. **Sync**: fetch, pull, push.
5. **History changes**: merge, rebase, cherry-pick.
6. **Conflict resolution** inside the app, in a three-pane view.
7. **Worktrees**: see them in the graph, open them in the repository's tab,
   and delete one together with its branch.
8. **Multiple repositories**, one tab each.
9. **GitHub pull requests**: which branches have one, and its state.

Constraints:

- No AI features, no telemetry, no account.
- Network access only through `git`, the GitHub pull request lookup, author
  avatars (GitHub, then Gravatar), the Paradev workspace lookup and signed app
  updates from GitHub Releases.
- Git operations run through the installed `git` CLI.
- An operation that can discard work asks for explicit confirmation.

Undecided:

- Submodules, Git LFS.
- License and distribution (signing, notarization) for the open-source
  release.

## Diff Review

Select **Review changes** or a file in the sidebar to review a commit or the
working copy in a resizable pane below the graph.
The graph stays visible and interactive. Selecting another commit updates the
review in place. Pressing Escape or closing the pane restores the graph to
full height and keeps the current selection and scroll position.

- Read all changed files in one continuous vertical scroll. Each file has a
  collapsible header that stays visible while reading its diff.
- Use the file list on the right as a table of contents. As the review scrolls,
  the list highlights the file at the top and keeps its row visible. Selecting
  a file jumps to its diff.
- For local changes, stage or unstage files and individual lines directly in
  the review. Keep the commit form accessible and preserve the reader's place
  as changes move between staged and unstaged.
- Keep resizing and scrolling responsive. Brief transitions can help users
  follow changes in layout. Respect the macOS Reduce Motion setting.

## Brand Commitments

- Name: **Canopy**, the tree seen from above.
- Visual quality is a product requirement. Fork was rejected as "much less
  pretty" than GitKraken.
- The graph is the one part to keep at GitKraken's level: the author calls it
  perfect. The rest of the interface is a modern design of its own, not a copy
  of GitKraken.
- Apps whose look the author likes: Discord, Slack and Paradev. They are
  references for the interface around the graph.

## Evidence on Hand

- `docs/prototype/gitgraph.py`: a prototype that renders a repository's graph to
  a static HTML page (dark background, one vivid color per lane, rounded lane
  curves, author initials in commit nodes, branch labels on the left). The
  author reviewed it on notom-platform and liked it. It is evidence of a
  direction the author responded to, not a design system.
- No users, testimonials, benchmarks or press exist. Do not invent any.

## Product Principles

1. **The graph is the product.** Actions start from the graph and their result
   shows up in it, instead of living on separate screens.
2. **Only what replaces daily use.** A feature earns its place by replacing
   something the author does in GitKraken. Nothing is added for completeness.
3. **Never lose work.** Destructive operations are explicit, confirmed, and
   recoverable whenever git allows it.
4. **Terminal-faithful.** The same git, config and credentials as the command
   line, with the same result.
5. **Instant.** Git work never blocks the interface; the app always feels
   faster than the tool it replaces.
