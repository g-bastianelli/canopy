---
name: Canopy
description: A pine and mint design system for a macOS Git client.
---

# Canopy Design System

## Overview

Canopy takes its dark pine surfaces and mint accent from the app icon. Keep the
workspace quiet so branch lanes, commit labels and the current selection are
easy to scan during a full day of work.

## Colors

[Theme tokens](src/theme.css) are the source of truth for color values. Use the
tokens by role in component styles.

| Token                | Use                                                 |
| -------------------- | --------------------------------------------------- |
| `--color-canvas`     | Main window and graph background                    |
| `--color-surface`    | Toolbars and side panels that need a separate plane |
| `--color-border`     | Subtle separators between surfaces                  |
| `--color-text`       | Primary content and control labels                  |
| `--color-text-muted` | Secondary labels and commit metadata                |
| `--color-accent`     | Primary actions, keyboard focus and selection       |
| `--color-on-accent`  | Text and icons on solid accent fills                |

Give graph lanes a dedicated palette with distinguishable hues and lightness
levels. Pair color with lane position, connections and ref labels. Use text or
an icon alongside color for operation status and errors.

## Typography

Use the macOS system sans-serif through `--font-ui`. Use `--font-size-body` for
the default UI text and `--font-size-title` for screen titles. Use a system
monospace font for hashes, command output and diffs.

## Layout

Use a 4 px spacing grid. The spacing token suffix counts those steps, so
`--space-2` groups closely related items and `--space-6` provides a screen inset.

## Elevation & Depth

Use the canvas for the main workspace and the lighter surface for toolbars and
panels. Add a subtle separator where adjacent regions need a clearer boundary.

## Components

The startup screen centers a horizontal lockup with the shipped icon and the
hand-drawn Canopy wordmark. Its lettering uses the same green tones, tapered
branches and ring-shaped nodes as the icon.

Keep the shared mint outline visible when controls receive keyboard focus. Use
an active indicator or label alongside color when a control changes state.
