use std::collections::BTreeSet;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::diff::{
    DiffHunk, DiffLine, DiffLineKind, parse_diff_header_path, parse_hunk_header, unquote_git_path,
};
use crate::git::error::CommandError;

/// Identifies one selectable line in a unified diff by its hunk and line index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DiffLineRef {
    pub hunk_index: u32,
    pub line_index: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PatchDirection {
    Stage,
    Unstage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawDiffLine {
    pub(crate) kind: DiffLineKind,
    pub(crate) old_line: Option<u32>,
    pub(crate) new_line: Option<u32>,
    pub(crate) raw_bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawDiffHunk {
    pub(crate) header: String,
    pub(crate) old_start: u32,
    pub(crate) old_count: u32,
    pub(crate) new_start: u32,
    pub(crate) new_count: u32,
    pub(crate) lines: Vec<RawDiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawDiffSection {
    pub(crate) rename_from: Option<Vec<u8>>,
    pub(crate) rename_to: Option<Vec<u8>>,
    pub(crate) old_header_path: Option<Vec<u8>>,
    pub(crate) new_header_path: Option<Vec<u8>>,
    pub(crate) new_file_mode: Option<String>,
    pub(crate) deleted_file_mode: Option<String>,
    pub(crate) hunks: Vec<RawDiffHunk>,
    pub(crate) is_truncated: bool,
}

impl RawDiffSection {
    #[must_use]
    pub(crate) fn to_diff_hunks(&self) -> Vec<DiffHunk> {
        self.hunks
            .iter()
            .map(|hunk| DiffHunk {
                header: hunk.header.clone(),
                old_start: hunk.old_start,
                old_count: hunk.old_count,
                new_start: hunk.new_start,
                new_count: hunk.new_count,
                lines: hunk
                    .lines
                    .iter()
                    .map(|line| DiffLine {
                        kind: line.kind,
                        old_line: line.old_line,
                        new_line: line.new_line,
                        text: String::from_utf8_lossy(&line.raw_bytes).into_owned(),
                    })
                    .collect(),
            })
            .collect()
    }
}

#[derive(Default)]
struct RawHunkTracker {
    in_hunk: bool,
    allow_no_newline: bool,
    cur_old: u32,
    cur_new: u32,
    rem_old: u32,
    rem_new: u32,
}

impl RawHunkTracker {
    const fn has_remaining(&self) -> bool {
        self.in_hunk && (self.rem_old > 0 || self.rem_new > 0)
    }

    const fn finish_if_complete(&mut self) {
        if self.rem_old == 0 && self.rem_new == 0 {
            self.in_hunk = false;
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RawHunkLineOutcome {
    NotHunkLine,
    Appended,
    LimitReached,
}

/// Computes a deterministic 128-bit digest + byte length over raw unified diff
/// bytes so stale line-selection requests are detected before applying a patch.
#[must_use]
pub(crate) fn diff_fingerprint(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0xaf63_bd4c_8601_b7df;
    for (idx, &byte) in bytes.iter().enumerate() {
        h1 ^= u64::from(byte);
        h1 = h1.wrapping_mul(0x0100_0000_01b3);
        let mixed = byte.wrapping_add(u8::try_from(idx & 0xff).unwrap_or(0));
        h2 ^= u64::from(mixed);
        h2 = h2.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h1:016x}{h2:016x}-{:x}", bytes.len())
}

/// Formats `prefix + path_bytes` for unified diff headers, C-quoting paths with
/// spaces, quotes, backslashes, control characters, or non-ASCII bytes.
#[must_use]
pub(crate) fn quote_git_patch_path(prefix: &[u8], path_bytes: &[u8]) -> Vec<u8> {
    let mut full = Vec::with_capacity(prefix.len() + path_bytes.len());
    full.extend_from_slice(prefix);
    full.extend_from_slice(path_bytes);

    let needs_quotes = full
        .iter()
        .any(|&byte| !(0x21..=0x7e).contains(&byte) || matches!(byte, b'"' | b'\\'));
    if !needs_quotes {
        return full;
    }

    let mut quoted = Vec::with_capacity(full.len() + 4);
    quoted.push(b'"');
    for &byte in &full {
        match byte {
            0x07 => quoted.extend_from_slice(br"\a"),
            0x08 => quoted.extend_from_slice(br"\b"),
            b'\t' => quoted.extend_from_slice(br"\t"),
            b'\n' => quoted.extend_from_slice(br"\n"),
            0x0b => quoted.extend_from_slice(br"\v"),
            0x0c => quoted.extend_from_slice(br"\f"),
            b'\r' => quoted.extend_from_slice(br"\r"),
            b'"' => quoted.extend_from_slice(br#"\""#),
            b'\\' => quoted.extend_from_slice(br"\\"),
            0x20..=0x7e => quoted.push(byte),
            other => {
                let mut octal = String::new();
                let _ = write!(octal, "\\{other:03o}");
                quoted.extend_from_slice(octal.as_bytes());
            }
        }
    }
    quoted.push(b'"');
    quoted
}

fn start_raw_hunk(
    raw_line: &[u8],
    current: &mut RawDiffSection,
    tracker: &mut RawHunkTracker,
    total_lines: usize,
    max_lines: usize,
) -> Result<bool, CommandError> {
    let header_line = String::from_utf8_lossy(raw_line);
    let Some(hunk_result) = parse_hunk_header(header_line.as_ref()) else {
        return Ok(false);
    };
    let (old_start, old_count, new_start, new_count) = hunk_result?;
    if total_lines >= max_lines && (old_count > 0 || new_count > 0) {
        current.is_truncated = true;
        return Ok(true);
    }
    current.hunks.push(RawDiffHunk {
        header: header_line.into_owned(),
        old_start,
        old_count,
        new_start,
        new_count,
        lines: Vec::new(),
    });
    *tracker = RawHunkTracker {
        in_hunk: true,
        allow_no_newline: false,
        cur_old: old_start,
        cur_new: new_start,
        rem_old: old_count,
        rem_new: new_count,
    };
    tracker.finish_if_complete();
    Ok(false)
}

/// Parses unified diff sections while preserving exact line bytes and file mode
/// headers so selected lines can be re-emitted into a `git apply` patch.
pub(crate) fn parse_raw_unified_diff_sections(
    bytes: &[u8],
    max_lines: usize,
) -> Result<Vec<RawDiffSection>, CommandError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }

    let mut sections: Vec<RawDiffSection> = Vec::new();
    let mut tracker = RawHunkTracker::default();
    let mut total_lines: usize = 0;

    let trimmed_bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    for raw_line in trimmed_bytes.split(|&byte| byte == b'\n') {
        if tracker.has_remaining()
            && let Some(current) = sections.last_mut()
        {
            match parse_raw_hunk_body_line(
                raw_line,
                current,
                &mut tracker,
                &mut total_lines,
                max_lines,
            ) {
                RawHunkLineOutcome::Appended => continue,
                RawHunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                RawHunkLineOutcome::NotHunkLine => {}
            }
        }

        if let Some(current) = sections.last_mut() {
            match try_append_raw_no_newline(
                raw_line,
                current,
                &mut tracker,
                &mut total_lines,
                max_lines,
            ) {
                RawHunkLineOutcome::Appended => continue,
                RawHunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                RawHunkLineOutcome::NotHunkLine => {}
            }
        }

        if raw_line.starts_with(b"diff --git ") {
            tracker.in_hunk = false;
            tracker.allow_no_newline = false;
            sections.push(RawDiffSection {
                rename_from: None,
                rename_to: None,
                old_header_path: None,
                new_header_path: None,
                new_file_mode: None,
                deleted_file_mode: None,
                hunks: Vec::new(),
                is_truncated: false,
            });
            continue;
        }

        let Some(current) = sections.last_mut() else {
            continue;
        };

        if parse_hunk_header(String::from_utf8_lossy(raw_line).as_ref()).is_some() {
            if start_raw_hunk(raw_line, current, &mut tracker, total_lines, max_lines)? {
                break;
            }
            continue;
        }

        if tracker.in_hunk {
            match parse_raw_hunk_body_line(
                raw_line,
                current,
                &mut tracker,
                &mut total_lines,
                max_lines,
            ) {
                RawHunkLineOutcome::Appended => continue,
                RawHunkLineOutcome::LimitReached => {
                    current.is_truncated = true;
                    break;
                }
                RawHunkLineOutcome::NotHunkLine => {
                    tracker.in_hunk = false;
                }
            }
        }

        parse_raw_section_header_metadata(raw_line, current);
    }

    Ok(sections)
}

fn parse_raw_section_header_metadata(raw_line: &[u8], section: &mut RawDiffSection) {
    if let Some(from) = raw_line.strip_prefix(b"rename from ") {
        section.rename_from = Some(unquote_git_path(from));
    } else if let Some(to) = raw_line.strip_prefix(b"rename to ") {
        section.rename_to = Some(unquote_git_path(to));
    } else if let Some(mode) = raw_line.strip_prefix(b"new file mode ") {
        section.new_file_mode = Some(String::from_utf8_lossy(mode).trim().to_owned());
    } else if let Some(mode) = raw_line.strip_prefix(b"deleted file mode ") {
        section.deleted_file_mode = Some(String::from_utf8_lossy(mode).trim().to_owned());
    } else if let Some(old_path) = raw_line.strip_prefix(b"--- ") {
        section.old_header_path = parse_diff_header_path(old_path, b"a/");
    } else if let Some(new_path) = raw_line.strip_prefix(b"+++ ") {
        section.new_header_path = parse_diff_header_path(new_path, b"b/");
    }
}

fn try_append_raw_no_newline(
    raw_line: &[u8],
    section: &mut RawDiffSection,
    tracker: &mut RawHunkTracker,
    total_lines: &mut usize,
    max_lines: usize,
) -> RawHunkLineOutcome {
    if !tracker.allow_no_newline || raw_line != b"\\ No newline at end of file" {
        return RawHunkLineOutcome::NotHunkLine;
    }
    let Some(hunk) = section.hunks.last_mut() else {
        return RawHunkLineOutcome::NotHunkLine;
    };
    if *total_lines >= max_lines {
        return RawHunkLineOutcome::LimitReached;
    }
    hunk.lines.push(RawDiffLine {
        kind: DiffLineKind::NoNewline,
        old_line: None,
        new_line: None,
        raw_bytes: raw_line.to_vec(),
    });
    tracker.allow_no_newline = false;
    *total_lines += 1;
    RawHunkLineOutcome::Appended
}

fn parse_raw_hunk_body_line(
    raw_line: &[u8],
    section: &mut RawDiffSection,
    tracker: &mut RawHunkTracker,
    total_lines: &mut usize,
    max_lines: usize,
) -> RawHunkLineOutcome {
    let no_newline = try_append_raw_no_newline(raw_line, section, tracker, total_lines, max_lines);
    if no_newline != RawHunkLineOutcome::NotHunkLine {
        return no_newline;
    }

    let Some(hunk) = section.hunks.last_mut() else {
        return RawHunkLineOutcome::NotHunkLine;
    };

    if raw_line.is_empty() && tracker.rem_old > 0 && tracker.rem_new > 0 {
        if *total_lines >= max_lines {
            return RawHunkLineOutcome::LimitReached;
        }
        let old_line = tracker.cur_old;
        let new_line = tracker.cur_new;
        tracker.cur_old = tracker.cur_old.saturating_add(1);
        tracker.cur_new = tracker.cur_new.saturating_add(1);
        tracker.rem_old -= 1;
        tracker.rem_new -= 1;
        hunk.lines.push(RawDiffLine {
            kind: DiffLineKind::Context,
            old_line: Some(old_line),
            new_line: Some(new_line),
            raw_bytes: Vec::new(),
        });
        tracker.allow_no_newline = true;
        *total_lines += 1;
        tracker.finish_if_complete();
        return RawHunkLineOutcome::Appended;
    }

    let Some((&prefix, content)) = raw_line.split_first() else {
        return RawHunkLineOutcome::NotHunkLine;
    };

    let diff_line = match prefix {
        b' ' if tracker.rem_old > 0 && tracker.rem_new > 0 => {
            if *total_lines >= max_lines {
                return RawHunkLineOutcome::LimitReached;
            }
            let old_line = tracker.cur_old;
            let new_line = tracker.cur_new;
            tracker.cur_old = tracker.cur_old.saturating_add(1);
            tracker.cur_new = tracker.cur_new.saturating_add(1);
            tracker.rem_old -= 1;
            tracker.rem_new -= 1;
            RawDiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(old_line),
                new_line: Some(new_line),
                raw_bytes: content.to_vec(),
            }
        }
        b'+' if tracker.rem_new > 0 => {
            if *total_lines >= max_lines {
                return RawHunkLineOutcome::LimitReached;
            }
            let new_line = tracker.cur_new;
            tracker.cur_new = tracker.cur_new.saturating_add(1);
            tracker.rem_new -= 1;
            RawDiffLine {
                kind: DiffLineKind::Addition,
                old_line: None,
                new_line: Some(new_line),
                raw_bytes: content.to_vec(),
            }
        }
        b'-' if tracker.rem_old > 0 => {
            if *total_lines >= max_lines {
                return RawHunkLineOutcome::LimitReached;
            }
            let old_line = tracker.cur_old;
            tracker.cur_old = tracker.cur_old.saturating_add(1);
            tracker.rem_old -= 1;
            RawDiffLine {
                kind: DiffLineKind::Deletion,
                old_line: Some(old_line),
                new_line: None,
                raw_bytes: content.to_vec(),
            }
        }
        _ => return RawHunkLineOutcome::NotHunkLine,
    };

    hunk.lines.push(diff_line);
    tracker.allow_no_newline = true;
    *total_lines += 1;
    tracker.finish_if_complete();
    RawHunkLineOutcome::Appended
}

#[derive(Debug, Clone)]
struct PatchLine<'a> {
    kind: DiffLineKind,
    bytes: &'a [u8],
    no_newline: bool,
}

fn attach_no_newline_flags(lines: &[RawDiffLine]) -> Vec<(usize, PatchLine<'_>)> {
    let mut attached: Vec<(usize, PatchLine<'_>)> = Vec::with_capacity(lines.len());
    for (idx, line) in lines.iter().enumerate() {
        if line.kind == DiffLineKind::NoNewline {
            continue;
        }
        let no_newline = lines
            .get(idx + 1)
            .is_some_and(|next| next.kind == DiffLineKind::NoNewline);
        attached.push((
            idx,
            PatchLine {
                kind: line.kind,
                bytes: &line.raw_bytes,
                no_newline,
            },
        ));
    }
    attached
}

fn transform_hunk_lines<'a>(
    hunk_index: usize,
    lines: &'a [RawDiffLine],
    selected: &BTreeSet<(usize, usize)>,
    direction: PatchDirection,
) -> (bool, Vec<PatchLine<'a>>) {
    let mut has_selected = false;
    let attached = attach_no_newline_flags(lines);
    let mut out = Vec::with_capacity(attached.len());

    for (orig_idx, line) in attached {
        let is_selected = selected.contains(&(hunk_index, orig_idx));
        if is_selected {
            has_selected = true;
        }
        match (direction, line.kind, is_selected) {
            (_, DiffLineKind::Context, _)
            | (
                PatchDirection::Stage | PatchDirection::Unstage,
                DiffLineKind::Addition | DiffLineKind::Deletion,
                true,
            ) => out.push(line),
            (PatchDirection::Stage, DiffLineKind::Addition, false)
            | (PatchDirection::Unstage, DiffLineKind::Deletion, false)
            | (_, DiffLineKind::NoNewline, _) => {}
            (PatchDirection::Stage, DiffLineKind::Deletion, false)
            | (PatchDirection::Unstage, DiffLineKind::Addition, false) => {
                out.push(PatchLine {
                    kind: DiffLineKind::Context,
                    bytes: line.bytes,
                    no_newline: line.no_newline,
                });
            }
        }
    }

    (has_selected, out)
}

fn normalize_no_newline_markers<'a>(lines: &[PatchLine<'a>]) -> Vec<PatchLine<'a>> {
    let mut normalized = Vec::with_capacity(lines.len() + 1);
    for idx in 0..lines.len() {
        let line = &lines[idx];
        if !line.no_newline {
            normalized.push(line.clone());
            continue;
        }

        let tail = &lines[idx + 1..];
        let has_later_old = tail
            .iter()
            .any(|next| matches!(next.kind, DiffLineKind::Context | DiffLineKind::Deletion));
        let has_later_new = tail
            .iter()
            .any(|next| matches!(next.kind, DiffLineKind::Context | DiffLineKind::Addition));

        match line.kind {
            DiffLineKind::Deletion => {
                normalized.push(PatchLine {
                    kind: DiffLineKind::Deletion,
                    bytes: line.bytes,
                    no_newline: !has_later_old,
                });
            }
            DiffLineKind::Addition => {
                normalized.push(PatchLine {
                    kind: DiffLineKind::Addition,
                    bytes: line.bytes,
                    no_newline: !has_later_new,
                });
            }
            DiffLineKind::Context => {
                if tail.is_empty() {
                    normalized.push(line.clone());
                } else if !has_later_old && has_later_new {
                    normalized.push(PatchLine {
                        kind: DiffLineKind::Deletion,
                        bytes: line.bytes,
                        no_newline: true,
                    });
                    normalized.push(PatchLine {
                        kind: DiffLineKind::Addition,
                        bytes: line.bytes,
                        no_newline: false,
                    });
                } else if has_later_old && !has_later_new {
                    normalized.push(PatchLine {
                        kind: DiffLineKind::Deletion,
                        bytes: line.bytes,
                        no_newline: false,
                    });
                    normalized.push(PatchLine {
                        kind: DiffLineKind::Addition,
                        bytes: line.bytes,
                        no_newline: true,
                    });
                } else {
                    normalized.push(PatchLine {
                        kind: DiffLineKind::Context,
                        bytes: line.bytes,
                        no_newline: false,
                    });
                }
            }
            DiffLineKind::NoNewline => {}
        }
    }
    normalized
}

fn count_old_and_new_lines(lines: &[PatchLine<'_>]) -> (u32, u32) {
    let mut old_count = 0u32;
    let mut new_count = 0u32;
    for line in lines {
        match line.kind {
            DiffLineKind::Context => {
                old_count = old_count.saturating_add(1);
                new_count = new_count.saturating_add(1);
            }
            DiffLineKind::Deletion => {
                old_count = old_count.saturating_add(1);
            }
            DiffLineKind::Addition => {
                new_count = new_count.saturating_add(1);
            }
            DiffLineKind::NoNewline => {}
        }
    }
    (old_count, new_count)
}

fn compute_adjusted_start(base_start: u32, other_count: u32, this_count: u32, delta: i64) -> u32 {
    if this_count == 0 {
        return 0;
    }
    if other_count == 0 && base_start == 0 {
        return 1;
    }
    let shifted = i64::from(base_start) + delta;
    u32::try_from(shifted.max(1)).unwrap_or(1)
}

fn emit_patch_header(
    out: &mut Vec<u8>,
    section: &RawDiffSection,
    path_bytes: &[u8],
    all_lines_selected: bool,
    direction: PatchDirection,
) {
    let a_path = quote_git_patch_path(b"a/", path_bytes);
    let b_path = quote_git_patch_path(b"b/", path_bytes);

    out.extend_from_slice(b"diff --git ");
    out.extend_from_slice(&a_path);
    out.push(b' ');
    out.extend_from_slice(&b_path);
    out.push(b'\n');

    match direction {
        PatchDirection::Stage => {
            if let Some(mode) = section.deleted_file_mode.as_deref()
                && all_lines_selected
            {
                out.extend_from_slice(b"deleted file mode ");
                out.extend_from_slice(mode.as_bytes());
                out.push(b'\n');
                out.extend_from_slice(b"--- ");
                out.extend_from_slice(&a_path);
                out.extend_from_slice(b"\n+++ /dev/null\n");
            } else {
                out.extend_from_slice(b"--- ");
                out.extend_from_slice(&a_path);
                out.extend_from_slice(b"\n+++ ");
                out.extend_from_slice(&b_path);
                out.push(b'\n');
            }
        }
        PatchDirection::Unstage => {
            if let Some(mode) = section.new_file_mode.as_deref()
                && all_lines_selected
            {
                out.extend_from_slice(b"new file mode ");
                out.extend_from_slice(mode.as_bytes());
                out.push(b'\n');
                out.extend_from_slice(b"--- /dev/null\n+++ ");
                out.extend_from_slice(&b_path);
                out.push(b'\n');
            } else if let Some(mode) = section.deleted_file_mode.as_deref() {
                out.extend_from_slice(b"deleted file mode ");
                out.extend_from_slice(mode.as_bytes());
                out.push(b'\n');
                out.extend_from_slice(b"--- ");
                out.extend_from_slice(&a_path);
                out.extend_from_slice(b"\n+++ /dev/null\n");
            } else {
                out.extend_from_slice(b"--- ");
                out.extend_from_slice(&a_path);
                out.extend_from_slice(b"\n+++ ");
                out.extend_from_slice(&b_path);
                out.push(b'\n');
            }
        }
    }
}

fn validate_selected_lines(
    section: &RawDiffSection,
    selected: &[DiffLineRef],
) -> Result<BTreeSet<(usize, usize)>, CommandError> {
    let mut selected_set: BTreeSet<(usize, usize)> = BTreeSet::new();
    for line_ref in selected {
        let hunk_idx = usize::try_from(line_ref.hunk_index)
            .map_err(|_| CommandError::internal("Hunk index overflow."))?;
        let line_idx = usize::try_from(line_ref.line_index)
            .map_err(|_| CommandError::internal("Line index overflow."))?;
        let hunk = section.hunks.get(hunk_idx).ok_or_else(|| {
            CommandError::internal(format!("Diff hunk index {hunk_idx} is out of range."))
        })?;
        let line = hunk.lines.get(line_idx).ok_or_else(|| {
            CommandError::internal(format!(
                "Diff line index {line_idx} in hunk {hunk_idx} is out of range."
            ))
        })?;
        if !matches!(line.kind, DiffLineKind::Addition | DiffLineKind::Deletion) {
            return Err(CommandError::internal(
                "Only added or deleted diff lines can be staged or unstaged.",
            ));
        }
        selected_set.insert((hunk_idx, line_idx));
    }
    Ok(selected_set)
}

fn append_hunk_to_patch(
    patch: &mut Vec<u8>,
    hunk_idx: usize,
    hunk: &RawDiffHunk,
    selected_set: &BTreeSet<(usize, usize)>,
    direction: PatchDirection,
    delta: &mut i64,
) {
    let (has_selected, transformed) =
        transform_hunk_lines(hunk_idx, &hunk.lines, selected_set, direction);
    if !has_selected {
        return;
    }
    let normalized = normalize_no_newline_markers(&transformed);
    let (out_old_count, out_new_count) = count_old_and_new_lines(&normalized);
    if out_old_count == 0 && out_new_count == 0 {
        return;
    }

    let (out_old_start, out_new_start) = match direction {
        PatchDirection::Stage => {
            let old_start = if out_old_count == 0 {
                hunk.old_start
            } else {
                hunk.old_start.max(1)
            };
            let new_start =
                compute_adjusted_start(hunk.old_start, out_old_count, out_new_count, *delta);
            *delta += i64::from(out_new_count) - i64::from(out_old_count);
            (old_start, new_start)
        }
        PatchDirection::Unstage => {
            let new_start = if out_new_count == 0 {
                hunk.new_start
            } else {
                hunk.new_start.max(1)
            };
            let old_start =
                compute_adjusted_start(hunk.new_start, out_new_count, out_old_count, *delta);
            *delta += i64::from(out_old_count) - i64::from(out_new_count);
            (old_start, new_start)
        }
    };

    let mut header = String::new();
    let _ = writeln!(
        header,
        "@@ -{out_old_start},{out_old_count} +{out_new_start},{out_new_count} @@"
    );
    patch.extend_from_slice(header.as_bytes());

    for line in normalized {
        let prefix = match line.kind {
            DiffLineKind::Context => b' ',
            DiffLineKind::Addition => b'+',
            DiffLineKind::Deletion => b'-',
            DiffLineKind::NoNewline => continue,
        };
        patch.push(prefix);
        patch.extend_from_slice(line.bytes);
        patch.push(b'\n');
        if line.no_newline {
            patch.extend_from_slice(b"\\ No newline at end of file\n");
        }
    }
}

/// Builds a unified diff patch containing only `selected` changed lines from
/// `section`, suitable for `git apply --cached` (Stage) or
/// `git apply --cached --reverse` (Unstage).
pub(crate) fn build_selected_lines_patch(
    section: &RawDiffSection,
    path_bytes: &[u8],
    selected: &[DiffLineRef],
    direction: PatchDirection,
) -> Result<Vec<u8>, CommandError> {
    if path_bytes.is_empty() {
        return Err(CommandError::internal("File path must not be empty."));
    }
    if selected.is_empty() {
        return Err(CommandError::internal(
            "Select at least one changed line to stage or unstage.",
        ));
    }

    let selected_set = validate_selected_lines(section, selected)?;
    let total_changeable_lines: usize = section
        .hunks
        .iter()
        .flat_map(|hunk| hunk.lines.iter())
        .filter(|line| matches!(line.kind, DiffLineKind::Addition | DiffLineKind::Deletion))
        .count();
    let all_lines_selected =
        total_changeable_lines > 0 && selected_set.len() == total_changeable_lines;

    let mut patch = Vec::new();
    emit_patch_header(
        &mut patch,
        section,
        path_bytes,
        all_lines_selected,
        direction,
    );

    let mut delta: i64 = 0;
    for (hunk_idx, hunk) in section.hunks.iter().enumerate() {
        append_hunk_to_patch(
            &mut patch,
            hunk_idx,
            hunk,
            &selected_set,
            direction,
            &mut delta,
        );
    }

    Ok(patch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::diff::MAX_DIFF_LINES;

    fn parse_single(raw: &[u8]) -> RawDiffSection {
        let mut sections =
            parse_raw_unified_diff_sections(raw, MAX_DIFF_LINES).expect("parse diff");
        assert_eq!(sections.len(), 1);
        sections.remove(0)
    }

    #[test]
    fn builds_stage_patch_for_subset_of_added_and_removed_lines() {
        let raw = b"\
diff --git a/app.txt b/app.txt
index 1111111..2222222 100644
--- a/app.txt
+++ b/app.txt
@@ -1,4 +1,5 @@
 keep1
-old1
-old2
+new1
+new2
+new3
 keep2
";
        let section = parse_single(raw);
        // Select `-old2` (idx 2) and `+new2` (idx 4) only.
        let patch = build_selected_lines_patch(
            &section,
            b"app.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 2,
                },
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 4,
                },
            ],
            PatchDirection::Stage,
        )
        .expect("build stage patch");

        let expected = "\
diff --git a/app.txt b/app.txt
--- a/app.txt
+++ b/app.txt
@@ -1,4 +1,4 @@
 keep1
 old1
-old2
+new2
 keep2
";
        assert_eq!(String::from_utf8_lossy(&patch), expected);
    }

    #[test]
    fn builds_unstage_patch_for_subset_of_added_and_removed_lines() {
        let raw = b"\
diff --git a/app.txt b/app.txt
index 1111111..2222222 100644
--- a/app.txt
+++ b/app.txt
@@ -1,4 +1,4 @@
 keep1
-old1
-old2
+new1
+new2
 keep2
";
        let section = parse_single(raw);
        // Unstage `-old1` (idx 1) and `+new2` (idx 4).
        let patch = build_selected_lines_patch(
            &section,
            b"app.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 4,
                },
            ],
            PatchDirection::Unstage,
        )
        .expect("build unstage patch");

        let expected = "\
diff --git a/app.txt b/app.txt
--- a/app.txt
+++ b/app.txt
@@ -1,4 +1,4 @@
 keep1
-old1
 new1
+new2
 keep2
";
        assert_eq!(String::from_utf8_lossy(&patch), expected);
    }

    #[test]
    fn adjusts_offsets_across_adjacent_and_skipped_hunks() {
        let raw = b"\
diff --git a/multi.txt b/multi.txt
index 1111111..2222222 100644
--- a/multi.txt
+++ b/multi.txt
@@ -1,3 +1,5 @@
 a
+b1
+b2
 c
 d
@@ -8,3 +10,2 @@
 h
-i
 j
@@ -15,2 +16,4 @@
 o
+p1
+p2
 q
";
        let section = parse_single(raw);
        // Hunk 0: select only +b1 (idx 1) -> net +1 line (so delta = +1)
        // Hunk 1: skip completely
        // Hunk 2: select +p2 (idx 2) -> old_start=15, new_start=15+1=16
        let stage_patch = build_selected_lines_patch(
            &section,
            b"multi.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
                DiffLineRef {
                    hunk_index: 2,
                    line_index: 2,
                },
            ],
            PatchDirection::Stage,
        )
        .expect("build adjacent hunk stage patch");

        let expected_stage = "\
diff --git a/multi.txt b/multi.txt
--- a/multi.txt
+++ b/multi.txt
@@ -1,3 +1,4 @@
 a
+b1
 c
 d
@@ -15,2 +16,3 @@
 o
+p2
 q
";
        assert_eq!(String::from_utf8_lossy(&stage_patch), expected_stage);

        // Now check Unstage direction on adjacent hunks:
        // Hunk 0: select +b1 (idx 1) -> +1 new, 0 old -> old_start=1, new_start=1, delta=-1
        // Hunk 1: select -i (idx 1) -> old_start=10+(-1)=9, new_start=10
        let unstage_patch = build_selected_lines_patch(
            &section,
            b"multi.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
                DiffLineRef {
                    hunk_index: 1,
                    line_index: 1,
                },
            ],
            PatchDirection::Unstage,
        )
        .expect("build adjacent hunk unstage patch");

        let expected_unstage = "\
diff --git a/multi.txt b/multi.txt
--- a/multi.txt
+++ b/multi.txt
@@ -1,4 +1,5 @@
 a
+b1
 b2
 c
 d
@@ -9,3 +10,2 @@
 h
-i
 j
";
        assert_eq!(String::from_utf8_lossy(&unstage_patch), expected_unstage);
    }

    #[test]
    fn handles_no_newline_at_eof_when_splitting_and_unstaging() {
        // Case 1: old lacked trailing newline, new added trailing newline + line c
        let raw_add = b"\
diff --git a/eof.txt b/eof.txt
index 1111111..2222222 100644
--- a/eof.txt
+++ b/eof.txt
@@ -1,2 +1,3 @@
 a
-b
\\ No newline at end of file
+b
+c
";
        let section_add = parse_single(raw_add);
        // Note: index 2 is NoNewline, index 3 is +b, index 4 is +c.
        // Stage only +c (idx 4): Context b had no_newline=true before +c,
        // so it splits into -b (\ No newline) +b, followed by +c.
        let stage_only_c = build_selected_lines_patch(
            &section_add,
            b"eof.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 4,
            }],
            PatchDirection::Stage,
        )
        .expect("stage +c on no-newline file");

        let expected_stage = "\
diff --git a/eof.txt b/eof.txt
--- a/eof.txt
+++ b/eof.txt
@@ -1,2 +1,3 @@
 a
-b
\\ No newline at end of file
+b
+c
";
        assert_eq!(String::from_utf8_lossy(&stage_only_c), expected_stage);

        // Case 2: both old and new lacked trailing newline, unstage only +c
        let raw_both = b"\
diff --git a/eof.txt b/eof.txt
index 1111111..2222222 100644
--- a/eof.txt
+++ b/eof.txt
@@ -1,2 +1,3 @@
 a
-b
\\ No newline at end of file
+b
+c
\\ No newline at end of file
";
        let section_both = parse_single(raw_both);
        // Index 4 is +c, index 5 is \ No newline. Unstaging only +c leaves +b as Context.
        let unstage_only_c = build_selected_lines_patch(
            &section_both,
            b"eof.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 4,
            }],
            PatchDirection::Unstage,
        )
        .expect("unstage +c on no-newline file");

        let expected_unstage = "\
diff --git a/eof.txt b/eof.txt
--- a/eof.txt
+++ b/eof.txt
@@ -1,2 +1,3 @@
 a
 b
+c
\\ No newline at end of file
";
        assert_eq!(String::from_utf8_lossy(&unstage_only_c), expected_unstage);
    }

    #[test]
    fn handles_no_newline_context_after_deletion_when_unstaging() {
        // Old had a\nb\nx\n, staged deleted x and removed newline on b;
        // unstage only -x (idx 2). +b (idx 3) becomes trailing Context with no_newline.
        let raw_del = b"\
diff --git a/eof.txt b/eof.txt
index 1111111..2222222 100644
--- a/eof.txt
+++ b/eof.txt
@@ -1,3 +1,2 @@
 a
-b
-x
+b
\\ No newline at end of file
";
        let section_del = parse_single(raw_del);
        let unstage_only_x = build_selected_lines_patch(
            &section_del,
            b"eof.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 2,
            }],
            PatchDirection::Unstage,
        )
        .expect("unstage -x with trailing no-newline +b");

        let expected_del = "\
diff --git a/eof.txt b/eof.txt
--- a/eof.txt
+++ b/eof.txt
@@ -1,3 +1,2 @@
 a
-x
 b
\\ No newline at end of file
";
        assert_eq!(String::from_utf8_lossy(&unstage_only_x), expected_del);
    }

    #[test]
    fn emits_new_and_deleted_file_headers_only_when_appropriate() {
        let raw_new = b"\
diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+one
+two
";
        let section_new = parse_single(raw_new);
        let partial_unstage = build_selected_lines_patch(
            &section_new,
            b"new.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 0,
            }],
            PatchDirection::Unstage,
        )
        .expect("partial unstage new file");
        let partial_str = String::from_utf8_lossy(&partial_unstage);
        assert!(!partial_str.contains("new file mode"));
        assert!(partial_str.contains("--- a/new.txt\n+++ b/new.txt\n"));

        let full_unstage = build_selected_lines_patch(
            &section_new,
            b"new.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 0,
                },
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
            ],
            PatchDirection::Unstage,
        )
        .expect("full unstage new file");
        let full_str = String::from_utf8_lossy(&full_unstage);
        assert!(full_str.contains("new file mode 100644\n--- /dev/null\n+++ b/new.txt\n"));

        let raw_deleted = b"\
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 1111111..0000000
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
";
        let section_deleted = parse_single(raw_deleted);
        let partial_stage_del = build_selected_lines_patch(
            &section_deleted,
            b"gone.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 0,
            }],
            PatchDirection::Stage,
        )
        .expect("partial stage delete");
        let partial_del_str = String::from_utf8_lossy(&partial_stage_del);
        assert!(!partial_del_str.contains("deleted file mode"));
        assert!(partial_del_str.contains("--- a/gone.txt\n+++ b/gone.txt\n"));

        let full_stage_del = build_selected_lines_patch(
            &section_deleted,
            b"gone.txt",
            &[
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 0,
                },
                DiffLineRef {
                    hunk_index: 0,
                    line_index: 1,
                },
            ],
            PatchDirection::Stage,
        )
        .expect("full stage delete");
        assert!(
            String::from_utf8_lossy(&full_stage_del)
                .contains("deleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n")
        );
    }

    #[test]
    fn quotes_special_paths_preserves_crlf_and_rejects_invalid_selections() {
        assert_eq!(quote_git_patch_path(b"a/", b"src/lib.rs"), b"a/src/lib.rs");
        assert_eq!(
            quote_git_patch_path(b"a/", b"my \"file\"\t.txt"),
            br#""a/my \"file\"\t.txt""#
        );

        let raw_crlf = b"diff --git a/win.txt b/win.txt\r\n--- a/win.txt\r\n+++ b/win.txt\r\n@@ -1,2 +1,2 @@\r\n keep\r\n-old\r\n+new\r\n";
        let section = parse_single(raw_crlf);
        let patch = build_selected_lines_patch(
            &section,
            b"my file.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 1,
            }],
            PatchDirection::Stage,
        )
        .expect("build crlf patch");
        assert!(
            patch
                .windows(b"-old\r\n".len())
                .any(|window| window == b"-old\r\n")
        );
        assert!(patch.starts_with(b"diff --git \"a/my file.txt\" \"b/my file.txt\"\n"));

        let err_empty =
            build_selected_lines_patch(&section, b"win.txt", &[], PatchDirection::Stage)
                .expect_err("empty selection rejected");
        assert!(err_empty.message.contains("at least one"));

        let err_context = build_selected_lines_patch(
            &section,
            b"win.txt",
            &[DiffLineRef {
                hunk_index: 0,
                line_index: 0,
            }],
            PatchDirection::Stage,
        )
        .expect_err("context line rejected");
        assert!(err_context.message.contains("added or deleted"));

        let err_oob = build_selected_lines_patch(
            &section,
            b"win.txt",
            &[DiffLineRef {
                hunk_index: 1,
                line_index: 0,
            }],
            PatchDirection::Stage,
        )
        .expect_err("out-of-bounds hunk rejected");
        assert!(err_oob.message.contains("out of range"));
    }
}
