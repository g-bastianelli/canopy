---
name: Canopy
description: A quiet dark pine and mint visual system for Canopy, a macOS desktop Git client built around the branch graph.
colors:
  mint-accent: "#79e6ac"
  mint-accent-hover: "#94eebc"
  mint-accent-active: "#5fd698"
  deep-pine-ink: "#081e1e"
  pine-canvas: "#0f1b18"
  pine-chrome: "#13221d"
  pine-surface: "#162620"
  pine-surface-raised: "#1f342d"
  pine-border: "#2e473d"
  pine-border-subtle: "#1d3129"
  pine-white: "#edf5ef"
  pine-sage-muted: "#9eb5a8"
  pine-sage-subtle: "#6c8578"
  amber-warning: "#f2c96b"
  coral-danger: "#f28b82"
  coral-ink: "#1f0908"
  sky-info: "#6ec6f5"
  iris-merged: "#c49bff"
  lane-cyan: "#26b6d4"
  lane-cobalt: "#3b8bff"
  lane-violet: "#b062fa"
  lane-magenta: "#e040c8"
  lane-rose: "#f43f8e"
  lane-crimson: "#f25555"
  lane-ember: "#f9733c"
  lane-gold: "#f2ca33"
  lane-lime: "#8ce646"
  lane-emerald: "#34d8a6"
typography:
  title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
    fontSize: "1.75rem"
    fontWeight: 650
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  heading:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
    fontSize: "0.9375rem"
    fontWeight: 650
    lineHeight: 1.4
    letterSpacing: "-0.01em"
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  row:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "0em"
  label:
    fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
    fontSize: "0.6875rem"
    fontWeight: 650
    lineHeight: 1.2
    letterSpacing: "0.06em"
  mono:
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace'
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: "0em"
rounded:
  xs: "3px"
  sm: "4px"
  md: "6px"
  lg: "10px"
  pill: "9999px"
spacing:
  space-1: "0.25rem"
  space-2: "0.5rem"
  space-3: "0.75rem"
  space-4: "1rem"
  space-5: "1.25rem"
  space-6: "1.5rem"
  space-8: "2rem"
components:
  button-primary:
    backgroundColor: "{colors.mint-accent}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.sm}"
    padding: "4px 12px"
    height: "26px"
  button-primary-hover:
    backgroundColor: "{colors.mint-accent-hover}"
  button-secondary:
    backgroundColor: "{colors.pine-surface-raised}"
    textColor: "{colors.pine-white}"
    rounded: "{rounded.sm}"
    padding: "4px 12px"
    height: "26px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.pine-sage-muted}"
    rounded: "{rounded.sm}"
    padding: "4px 10px"
    height: "26px"
  button-danger:
    backgroundColor: "{colors.pine-surface}"
    textColor: "{colors.coral-danger}"
    rounded: "{rounded.sm}"
    padding: "4px 12px"
    height: "26px"
  tab-active:
    backgroundColor: "{colors.pine-canvas}"
    textColor: "{colors.pine-white}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  tab-inactive:
    backgroundColor: "transparent"
    textColor: "{colors.pine-sage-muted}"
    rounded: "{rounded.md}"
    padding: "0 10px"
    height: "28px"
  pill-head:
    backgroundColor: "{colors.lane-cyan}"
    textColor: "{colors.deep-pine-ink}"
    rounded: "{rounded.sm}"
    padding: "0 6px"
    height: "20px"
  pill-local:
    textColor: "{colors.pine-white}"
    rounded: "{rounded.sm}"
    padding: "0 6px"
    height: "20px"
  pill-tag:
    backgroundColor: "{colors.pine-surface-raised}"
    textColor: "{colors.pine-sage-muted}"
    rounded: "{rounded.pill}"
    padding: "0 7px"
    height: "20px"
  pr-badge-merged:
    backgroundColor: "color-mix(in srgb, #c49bff 14%, #0f1b18)"
    textColor: "{colors.iris-merged}"
    rounded: "{rounded.sm}"
    padding: "0 6px"
    height: "20px"
  operation-banner:
    backgroundColor: "color-mix(in srgb, #f2c96b 10%, #162620)"
    textColor: "{colors.pine-sage-muted}"
    padding: "7px 14px"
  panel-side:
    backgroundColor: "{colors.pine-surface}"
    textColor: "{colors.pine-white}"
    width: "390px"
  dialog-surface:
    backgroundColor: "{colors.pine-surface-raised}"
    textColor: "{colors.pine-white}"
    rounded: "{rounded.lg}"
    padding: "16px"
    width: "420px"
---

# Design System: Canopy

## Overview

**Creative North Star: "The Quiet Pine Canopy"**

Canopy takes its deep pine surfaces and luminous mint accent from the shipped app icon and hand-drawn wordmark, approved by the author as Direction Option A (seed `seed:ee8df3bb4c1d42cf`). Because Canopy sits open all day on macOS beside a code editor, a terminal, and Paradev, the surrounding workspace remains calm and restrained so branch lanes, commit pills, working-copy diffs, and active selections stay effortless to scan.

The visual grammar pairs macOS desktop conventions with the branch-graph clarity of `docs/prototype/gitgraph.py`: fixed-rhythm columns, quadratic Bezier lane curves, author avatars (initials as fallback) inside commit nodes, and crisp state encoding that never relies on color alone. Confirmed anti-references are Electron-style feature chrome, decorative gradients or halos behind neutral UI, and runtime webfont requests.

**Key Characteristics:**

- Deep pine neutral planes (`#0f1b18` canvas, `#13221d` chrome, `#162620` panel, `#1f342d` raised controls) separated by crisp 1 px borders rather than soft drop shadows.
- Mint accent (`#79e6ac`) reserved strictly for primary actions, keyboard focus rings, working-copy indicators, and active selections.
- High-contrast 10-lane graph palette paired with dark pine ink (`#081e1e`) inside commit nodes and `HEAD` pills.
- Zero runtime network dependencies for UI chrome: macOS system sans and monospace fonts only. The CSP admits remote images from `avatars.githubusercontent.com` and `gravatar.com` for author avatars, nothing else.

## Colors

The palette layers four pine neutral planes beneath a restrained semantic system and a vivid 10-lane graph spectrum, defined canonically in [src/theme.css](src/theme.css) and imported at line 1 of [src/main.css](src/main.css).

### Primary

- **Mint Accent** (`#79e6ac`): Primary call-to-action fills (`Commit`, `Push`, `Install and restart`), keyboard `:focus-visible` outlines, active text selection, working-copy dashed indicator, and selected-row inset rule. Hover shifts to (`#94eebc`) and pressed shifts to (`#5fd698`).
- **Deep Pine Ink** (`#081e1e`): Foreground text and icons on solid Mint Accent buttons and inside all 10 commit-node circles and `HEAD` branch pills (4.72:1 to 11.13:1 WCAG contrast).

### Neutral

- **Pine Canvas** (`#0f1b18`): Primary graph scroll surface, diff viewer background, and active tab body so the graph merges seamlessly into its tab.
- **Pine Chrome** (`#13221d`): Top macOS window titlebar, inactive repository tab strip, and sync toolbar plane.
- **Pine Surface** (`#162620`): Side detail panel, column header strip, banners, and form backgrounds.
- **Pine Surface Raised** (`#1f342d`): Secondary buttons, tag/worktree/SHA pills, tooltips, and modal dialog containers.
- **Pine Border** (`#2e473d`) and **Pine Border Subtle** (`#1d3129`): Structural 1 px pane dividers, control strokes, and internal row separators.
- **Pine White** (`#edf5ef`), **Pine Sage Muted** (`#9eb5a8`), and **Pine Sage Subtle** (`#6c8578`): Primary commit subjects and labels, secondary author/date/metadata text, and disabled or placeholder copy.

### Semantic & Diff

- **Success** (`#79e6ac`): Clean/staged confirmations, added diff lines (`rgba(121, 230, 172, 0.12)` background), and open GitHub pull request badges.
- **Warning** (`#f2c96b`): In-progress merge/rebase/cherry-pick banners, modified file badges (`M`), missing worktree or missing restored-tab states, and force-push-with-lease notices.
- **Danger** (`#f28b82` with `#1f0908` dark ink on solid fills): Destructive confirmations (`Delete branch`, `Discard`, `Abort`), deleted diff lines (`rgba(242, 139, 130, 0.13)` background), closed PR badges, and inline form/git errors.
- **Info** (`#6ec6f5`): Diff hunk headers (`@@ ... @@`, `rgba(110, 198, 245, 0.09)` background), incoming conflict pane highlights, and fetch/sync telemetry.
- **Merged** (`#c49bff`): GitHub pull request merged badges and borders on merged branches (D6).

### Graph Lanes

Ten saturated, hue-separated lane colors cycle modulo 10 (`--color-lane-0` through `--color-lane-9`) against `#0f1b18`: Cyan (`#26b6d4`), Cobalt (`#3b8bff`), Violet (`#b062fa`), Magenta (`#e040c8`), Rose (`#f43f8e`), Crimson (`#f25555`), Ember (`#f9733c`), Gold (`#f2ca33`), Lime (`#8ce646`), and Emerald (`#34d8a6`). Every lane pairs with `#081e1e` node ink (`--color-lane-*-ink`).

### Named Rules

**The Quiet Workbench Rule.** Chrome, side panels, and neutral borders never compete with the 10-lane branch graph; Mint Accent appears only where an element is primary, focused, or currently selected.

**The Dual-Signal Rule.** Operation status, pull request state, file change types, and errors always pair color with explicit text, shape, or an SVG icon (`M`/`A`/`D`/`R`, dashed vs. solid rings, cloud icon) so state stays legible without relying on hue alone.

## Typography

**Display & UI Font:** `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif` (zero bundled or remote webfont downloads).
**Code & Hash Font:** `ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace`.

**Character:** Compact, crisp macOS system sans with tight fixed `rem` steps (1.125–1.2 ratio across workbench controls) paired with monospace for SHAs, branch/ref inputs, command output, and diffs.

### Hierarchy

- **Title** (650 weight, `1.75rem` / 28 px, 1.2 line-height, `-0.02em` tracking): Startup screen and empty-repository hero headings only.
- **Heading** (650 weight, `0.9375rem` / 15 px, 1.4 line-height, `-0.01em` tracking): Commit detail titles and modal dialog titles.
- **Body** (400 weight, `0.875rem` / 14 px, 1.5 line-height): Dialog descriptions, error explanations, and banner copy (65–75 ch max measure).
- **Row** (400–550 weight, `0.8125rem` / 13 px, 1.4 line-height): Graph commit subjects, author column, and file list paths.
- **Label** (650 weight, `0.6875rem` / 11 px, 1.2 line-height, `0.06em` tracking, uppercase): Column headers (`BRANCH / TAG`, `GRAPH`, `MESSAGE`, `AUTHOR`, `DATE`) and side-panel section headers.
- **Mono** (500 weight, `0.75rem` / 12 px, 1.45 line-height): Commit SHAs, parent hashes, unified diffs, conflict panes, and equivalent terminal git commands.

### Named Rules

**The Tabular Numerals Rule.** Commit SHAs, dates, line numbers, file counts, and download progress readouts enforce `font-variant-numeric: tabular-nums` so rows and diffs align vertically as content updates.

**The Offline System Font Rule.** Never add `@font-face` CDN links or external font URLs; Canopy relies solely on macOS system stacks to satisfy AC-107 and keep the Tauri CSP untouched.

## Layout

Canopy uses a 4 px spacing grid (`--space-1` = 4 px through `--space-8` = 32 px) inside a single unified macOS window (minimum `900×560`, default `1280×800`).

- **Top Tab Bar & Sync Toolbar (`38px` height):** Full-width chrome strip containing macOS traffic-light clearance, horizontal repository tabs, the `+` open-repository trigger, and right-aligned sync controls (`Fetch`, `Pull`, `Push`).
- **Contextual Banner Strip:** Full-width bar directly below the tab bar when an update, conflict/operation state, or `gh` warning is active; pushes content smoothly rather than covering the graph.
- **Main Split Workbench:** Fluid graph pane on the left (`1fr`, minimum `510px`) paired with a right detail side panel (`390px` fixed width on desktop, collapsible or stacked below on narrow splits) separated by a 1 px `--color-border` hairline.
- **Graph Column Rhythm:** Sticky `26px` header strip above `30px` virtualized rows (`260px` right-aligned refs column, dynamic SVG lane canvas at `22px` per lane, `1fr` truncated commit message, `112px` author, `96px` right-aligned date).

## Elevation & Depth

Canopy uses tonal plane separation and 1 px hairlines at rest rather than drop shadows: Chrome (`#13221d`) → Canvas (`#0f1b18`) → Side Panel (`#162620`) → Raised Controls (`#1f342d`). Shadows are reserved strictly for floating layers that sit above the workbench.

### Shadow Vocabulary

- **Popover / Floating Banner** (`0 8px 24px rgba(0, 0, 0, 0.42)`): Context menus, overflow `+N` ref popovers, remote pickers, and fixed startup update banners.
- **Modal Dialog** (`0 20px 48px rgba(0, 0, 0, 0.58)` over `--color-backdrop` `rgba(6, 13, 11, 0.72)`): Confirmation dialogs, interactive rebase editor, and branch creation prompts.

### Named Rules

**The Flat-By-Default Rule.** Panes, rows, pills, and cards sit flat on 1 px borders (`--color-border` / `--color-border-subtle`); ambient shadows appear only on `<dialog>` and floating `<popover>` surfaces.

## Shapes

- **Corner Scale:** `3px` (`--radius-xs`) on tiny file-change badges (`A`/`M`/`D`/`R`); `4px` (`--radius-sm`) on buttons, inputs, branch/PR/worktree pills, and SHA chips; `6px` (`--radius-md`) on repository tabs and diff containers; `10px` (`--radius-lg`) on banners and modal dialogs; `9999px` (`--radius-pill`) on tag pills and status dots.
- **Graph Geometry (from `docs/prototype/gitgraph.py`):** `30px` row height, `22px` lane pitch, `2px` rounded-cap lane strokes, quadratic Bezier turns of `15px` radius, `9px` radius solid commit circles holding the author avatar inside a `1.5px` lane-colored ring (8 px bold centered initials when no avatar loads), `5.5px` hollow ring merge nodes filled with `--color-canvas`, `15×15px` (`4px` radius) outlined stash squares, and `7.5px` dashed Mint Accent ring for the working-copy node above `HEAD`.

## Components

Every interactive component specifies all states: default, hover, `:focus-visible` (`2px` Mint Accent outline with `2px` offset), active, disabled (`opacity: 0.42`, `cursor: not-allowed`), loading, and error. Transitions use `120ms` (`--duration-fast`) to `180ms` (`--duration-standard`) with `cubic-bezier(0.2, 0, 0, 1)` and disable under `prefers-reduced-motion: reduce`.

### Buttons & Controls

- **Shape & Sizing:** Gently rounded `4px` radius (`--radius-sm`), `26px` compact workbench height (`4px 12px` padding), `550–650` font weight.
- **Primary:** Solid Mint Accent (`#79e6ac`) fill with `#081e1e` ink (`Commit`, `Push`, `Install and restart`). Hover lightens to `#94eebc`; active presses to `#5fd698`.
- **Secondary:** Raised pine (`#1f342d`) fill, `1px solid #2e473d` border, `#edf5ef` text (`Fetch`, `Pull`). Hover applies `--color-surface-hover`.
- **Ghost:** Transparent background, `#9eb5a8` text (`Dismiss`, `Cancel`, `Copy`). Hover adds `--color-surface-hover` and shifts text to `#edf5ef`.
- **Danger:** Tinted coral surface (`16%` `--color-danger` over `--color-surface`), `60%` coral border, `#f28b82` text (`Abort`, `Discard`, `Delete branch`); solid `#f28b82` with `#1f0908` ink when confirming an irreversible delete.

### Inputs & Forms

- **Text Fields & Commit Form:** `#0f1b18` inset background, `1px solid #2e473d` stroke, `4px` radius, `28px` height (`Commit` summary input + multiline description + `Amend` toggle switch).
- **Focus / Error / Disabled:** Focus switches border to `--color-accent` with the shared focus ring; validation errors (invalid ref name, missing summary) switch border to `--color-danger` with inline explanatory text below; disabled dims to `0.42` opacity.

### Tab Bar

- **Repository Tabs:** `28px` height, `6px` radius, `12px` font size. Active tab uses `#0f1b18` fill with `1px solid #2e473d` border to fuse visually with the graph canvas below; inactive tabs sit flush on `#13221d` chrome with `#9eb5a8` text and brighten on hover.
- **States:** Active sync/auto-fetch shows a subtle `6px` mint dot; auto-fetch failure shows a non-blocking warning icon with tooltip; missing/corrupt restored tab renders `#f2c96b` warning text with path tooltip and close (`×`) button.

### Graph Rows & Label Anatomy

- **Row States:** `30px` height. Hover applies `rgba(237, 245, 239, 0.05)` (`--color-surface-hover`). Selected row applies `rgba(121, 230, 172, 0.11)` fill plus a `2px` inset left Mint Accent rule. Merge commit subjects dim to `#9eb5a8`; the working-copy row highlights in `#79e6ac`.
- **Ref Connector & Overflow:** Rows with refs draw a horizontal `1.5px` lane-colored tick at `45%` opacity from the refs column to the node. When more than one label attaches to a commit, `+N` (`--color-surface-raised`) summarizes hidden refs in a hover popover.
- **Label Variants (`20px` height, `4px` radius except tags):**
  - Local branches lead with a monitor icon. When a matching remote branch points to the same commit, a cloud appears beside the monitor on the same label.
  - The current branch uses a solid `--color-lane-*` fill with `#081e1e` 700-weight text.
  - Other local branches use a `24%` lane tint over canvas with a `70%` lane border.
  - Separate remote labels lead with a cloud icon and use a transparent background, `60%` lane border and `#9eb5a8` text.
  - Tag: `10px` pill radius, `#1f342d` fill, `#2e473d` border.
  - A local branch checked out in another worktree names that folder in its tooltip. Double-clicking the branch opens that worktree in Canopy. When the Paradev CLI is installed, a separate 20px button displays Paradev’s macOS menu bar icon and opens the corresponding workspace.
  - Standalone worktrees keep the fork icon and folder name. A missing folder carries an amber warning icon and a “missing” label.
  - Pull request badges pair the number with a state icon. The tooltip and accessible name spell out the state. Open uses mint, Merged uses iris, Draft uses muted sage and Closed uses coral.
  - Eligible merged branches show a 20px trash button immediately after the PR badge, before the Paradev button when present. It turns coral on hover and opens the usual deletion checks and confirmation.

### Side Panel

- **Commit Detail & Working Copy:** Fixed `390px` right plane on `#162620` divided by `--color-border-subtle` sections. Displays full commit message, copyable monospace SHA chip, parent links, and a file list with `16×16px` `A`/`M`/`D`/`R` badges. Selecting a file opens the review at its diff. The active row follows the file at the top of the review.
- **Diff review** opens below the interactive graph. The graph starts at 40% of the available height. Drag the divider or use the up and down arrow keys to resize it between 20% and 70%. Canopy remembers the split. The sidebar stays on the right while reviewing.
- **Unified diffs** share a single vertical scroll area. Each file has a sticky, collapsible header with its path, change counts and applicable staging actions. Use `--color-diff-add-bg` and `--color-diff-del-bg` for changes, `--color-diff-selected-bg` for line staging and `--color-diff-hunk-bg` for hunk headers.
- **Three-Pane Conflict View:** Uses the same monospace diff surface tokens with explicit branch/commit side headers (never "ours"/"theirs"): Current (`--color-conflict-current-bg`), Editable Result, and Incoming (`--color-conflict-incoming-bg`).

### Banners

- **Operation Banner (Merge / Rebase / Cherry-Pick vs. Stash Apply):** Full-width strip above the graph tinted `10%` `--color-warning` over `--color-surface` with a `40%` warning bottom border, naming the active operation and remaining conflict count. Merge, rebase, and cherry-pick banners offer `Continue` (disabled until 0 conflicts), `Skip` when applicable, and `Abort` danger button; a conflicted stash apply or pop banner offers `Abort` only (no `Continue`) and dismisses automatically once every conflicted file is resolved (AC-029, AC-083).
- **Update & Inline Notice Banners:** Fixed or docked `--color-surface` bar (`10px` radius, `--shadow-popover`), border accented with `--color-accent` for available/installing updates and `--color-danger` for failures (`Retry` + `Dismiss`), plus `<progress>` bar for downloads.

### Dialogs

- **Confirmation & Prompt Modals:** Native `<dialog>` (`420px` max width, `#1f342d` surface, `1px solid #2e473d` border, `10px` radius, `--shadow-dialog`, `16px` padding) over `--color-backdrop`. Destructive actions (`reset --hard`, `discard`, `delete branch`, `force push with lease`, `stash drop`, `abort`) always state exact irreversible impact and pair a ghost `Cancel` button with a right-aligned Danger action.

### Startup Screen

- Centered horizontal lockup combining the shipped Canopy icon (`src-tauri/icons/canopy.svg`) and hand-drawn wordmark (`src/canopy-wordmark.svg`) over `--color-canvas`, with the update banner anchored at top center when active.

## Do's and Don'ts

### Do:

- **Do** consume semantic CSS custom properties from [src/theme.css](src/theme.css) for every surface, text, lane, diff, and focus state rather than hardcoding hex values in components.
- **Do** pair every color-coded state (merge conflicts, PR state, changed files, errors) with text, shape, or a crisp inline SVG icon.
- **Do** keep `font-variant-numeric: tabular-nums` on commit hashes, dates, diff line numbers, and progress percentages.
- **Do** require an explicit confirmation dialog for any operation that discards commits or working-tree changes.
- **Do** keep transitions at `120–180ms` (`--duration-fast` / `--duration-standard`) and honor `prefers-reduced-motion: reduce`.

### Don't:

- **Don't** add external webfont links, remote icon CDNs, or relax the CSP in `src-tauri/tauri.conf.json`.
- **Don't** decorate UI cards or panels with ambient colored halos, gradient text, backdrop blur, or one-sided accent stripes on rounded boxes.
- **Don't** invent custom scrollbars, non-standard modal mechanics, or decorative entrance animations on workbench load.
- **Don't** spend Mint Accent (`#79e6ac`) on inactive pills, secondary metadata, or non-interactive labels.
