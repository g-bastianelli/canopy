use std::collections::BTreeSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::git::error::CommandError;
use crate::git::history::{
    DEFAULT_HISTORY_PAGE_SIZE, HistoryPage, is_valid_commit_oid, read_history_page,
    read_stash_base_commits,
};
use crate::git::refs::{HeadState, RepositoryRefs, has_stash_ref, read_refs};
use crate::git::runner::ProcessRunner;
use crate::git::stashes::{StashEntry, read_stashes};
use crate::git::worktrees::{WorktreeInfo, read_worktrees};

/// Initial graph payload combining refs, worktrees, stashes, and the first history page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GraphSnapshot {
    pub refs: RepositoryRefs,
    pub worktrees: Vec<WorktreeInfo>,
    pub stashes: Vec<StashEntry>,
    pub history: HistoryPage,
}

pub(crate) fn read_graph_snapshot(
    runner: &ProcessRunner,
    repo_path: &Path,
    page_size: Option<u32>,
) -> Result<GraphSnapshot, CommandError> {
    let (refs, has_stash) = read_refs(runner, repo_path)?;
    let worktrees = read_worktrees(runner, repo_path)?;
    let stashes = read_stashes(runner, repo_path, has_stash)?;
    let stash_bases: Vec<String> = stashes
        .iter()
        .map(|stash| stash.base_commit.clone())
        .collect();
    let extra_tips = collect_extra_history_tips(&worktrees, Some(&refs.head), &stash_bases);
    let history = read_history_page(
        runner,
        repo_path,
        &extra_tips,
        0,
        page_size.unwrap_or(DEFAULT_HISTORY_PAGE_SIZE),
    )?;

    Ok(GraphSnapshot {
        refs,
        worktrees,
        stashes,
        history,
    })
}

/// Reads a subsequent history page starting at `offset`.
///
/// Offsets are evaluated against the repository's live ref, worktree, and stash
/// state; callers must reload from `offset = 0` when `repository-changed` fires
/// (AC-015).
pub(crate) fn read_history_page_for_repo(
    runner: &ProcessRunner,
    repo_path: &Path,
    offset: u32,
    page_size: Option<u32>,
) -> Result<HistoryPage, CommandError> {
    let worktrees = read_worktrees(runner, repo_path)?;
    let has_stash = has_stash_ref(runner, repo_path)?;
    let stash_bases = read_stash_base_commits(runner, repo_path, has_stash)?;
    let extra_tips = collect_extra_history_tips(&worktrees, None, &stash_bases);

    read_history_page(
        runner,
        repo_path,
        &extra_tips,
        offset,
        page_size.unwrap_or(DEFAULT_HISTORY_PAGE_SIZE),
    )
}

fn collect_extra_history_tips(
    worktrees: &[WorktreeInfo],
    head: Option<&HeadState>,
    stash_base_commits: &[String],
) -> Vec<String> {
    let mut tips = BTreeSet::new();

    if let Some(HeadState::Detached { commit }) = head
        && is_valid_commit_oid(commit)
    {
        tips.insert(commit.clone());
    }

    for worktree in worktrees {
        if let Some(head_oid) = &worktree.head
            && is_valid_commit_oid(head_oid)
        {
            tips.insert(head_oid.clone());
        }
    }

    for base in stash_base_commits {
        if is_valid_commit_oid(base) {
            tips.insert(base.clone());
        }
    }

    tips.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::history::GraphCommit;
    use crate::git::refs::{BranchUpstream, LocalBranchRef, RemoteBranchRef, TagRef};
    use crate::git::runner::GitRunMode;
    use crate::shell_env::{ExecutableKind, ShellEnv};
    use std::ffi::OsStr;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn real_git_runner() -> ProcessRunner {
        let env = ShellEnv::detect();
        assert!(
            env.executable(ExecutableKind::Git).is_some(),
            "system must have a working git executable for integration tests"
        );
        ProcessRunner::new(Arc::new(env))
    }

    fn git_run<I, S>(runner: &ProcessRunner, dir: &Path, args: I) -> String
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let output = runner
            .run_git(dir, GitRunMode::Mutation, args)
            .expect("git command succeeds");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn init_empty_repo(runner: &ProcessRunner, dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git_run(runner, dir, ["init", "-b", "main"]);
        git_run(runner, dir, ["config", "core.hooksPath", "/dev/null"]);
    }

    fn commit_file(
        runner: &ProcessRunner,
        dir: &Path,
        file_name: &str,
        content: &str,
        message: &str,
    ) -> String {
        let file_path = dir.join(file_name);
        if let Some(parent) = file_path.parent() {
            fs::create_dir_all(parent).expect("create file parent");
        }
        fs::write(&file_path, content).expect("write file");
        git_run(runner, dir, ["add", file_name]);
        git_run(
            runner,
            dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                message,
            ],
        );
        git_run(runner, dir, ["rev-parse", "HEAD"])
    }

    fn create_lightweight_tag(runner: &ProcessRunner, dir: &Path, name: &str, target: &str) {
        git_run(
            runner,
            dir,
            [
                "-c",
                "tag.gpgsign=false",
                "-c",
                "tag.forceSignAnnotated=false",
                "tag",
                name,
                target,
            ],
        );
    }

    #[test]
    fn empty_repository_returns_empty_page_and_unborn_head() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("empty");
        init_empty_repo(&runner, &repo_dir);

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("empty snapshot");
        assert_eq!(
            snapshot.refs.head,
            HeadState::Unborn {
                name: "main".to_owned(),
                ref_name: "refs/heads/main".to_owned(),
            }
        );
        assert_eq!(snapshot.refs.local_branches, []);
        assert_eq!(snapshot.refs.remote_branches, []);
        assert_eq!(snapshot.refs.tags, []);
        assert_eq!(snapshot.worktrees.len(), 1);
        assert_eq!(snapshot.worktrees[0].head, None);
        assert!(snapshot.worktrees[0].is_current);
        assert_eq!(snapshot.stashes, []);
        assert_eq!(
            snapshot.history,
            HistoryPage {
                commits: Vec::new(),
                offset: 0,
                page_size: DEFAULT_HISTORY_PAGE_SIZE,
                has_more: false,
                next_offset: None,
            }
        );
    }

    #[test]
    fn linear_branches_merges_and_tags() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_empty_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "root");
        let c2 = commit_file(&runner, &repo_dir, "a.txt", "2\n", "main two");

        git_run(&runner, &repo_dir, ["checkout", "-b", "feature/topic"]);
        let c3 = commit_file(&runner, &repo_dir, "b.txt", "3\n", "topic three");

        git_run(&runner, &repo_dir, ["checkout", "main"]);
        let c4 = commit_file(&runner, &repo_dir, "a.txt", "4\n", "main four");

        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "merge",
                "--no-ff",
                "feature/topic",
                "-m",
                "merge feature/topic",
            ],
        );
        let merge_sha = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);

        // Lightweight tag, annotated tag, and non-commit blob tag.
        create_lightweight_tag(&runner, &repo_dir, "light-v0", &c1);
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "-c",
                "tag.gpgsign=false",
                "-c",
                "tag.forceSignAnnotated=false",
                "tag",
                "-a",
                "v1.0.0",
                "-m",
                "release v1.0.0",
                &merge_sha,
            ],
        );
        let blob_sha = git_run(&runner, &repo_dir, ["rev-parse", "HEAD:a.txt"]);
        create_lightweight_tag(&runner, &repo_dir, "blob-only", &blob_sha);

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("snapshot");
        assert_eq!(
            snapshot.refs.head,
            HeadState::Branch {
                name: "main".to_owned(),
                ref_name: "refs/heads/main".to_owned(),
                commit: merge_sha.clone(),
                is_lossy_name: false,
            }
        );

        let hashes: Vec<&str> = snapshot
            .history
            .commits
            .iter()
            .map(|commit| commit.hash.as_str())
            .collect();
        assert_eq!(hashes.len(), 5);
        assert_eq!(hashes[0], merge_sha);
        assert_eq!(hashes[4], c1);
        assert_eq!(snapshot.history.commits[0].parents, vec![c4, c3]);
        assert_eq!(snapshot.history.commits[0].author_name, "Canopy Author");
        assert_eq!(
            snapshot.history.commits[0].author_email,
            "author@example.com"
        );
        assert!(snapshot.history.commits[0].author_timestamp > 0);
        assert_eq!(snapshot.history.commits[0].subject, "merge feature/topic");
        assert!(hashes.contains(&c2.as_str()));

        assert_eq!(
            snapshot.refs.tags,
            vec![
                TagRef {
                    name: "light-v0".to_owned(),
                    ref_name: "refs/tags/light-v0".to_owned(),
                    target: c1,
                    is_annotated: false,
                },
                TagRef {
                    name: "v1.0.0".to_owned(),
                    ref_name: "refs/tags/v1.0.0".to_owned(),
                    target: merge_sha,
                    is_annotated: true,
                },
            ]
        );
    }

    #[test]
    fn excludes_notes_and_custom_ref_namespaces() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_empty_repo(&runner, &repo_dir);

        let main_sha = commit_file(&runner, &repo_dir, "a.txt", "1\n", "main commit");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "notes",
                "add",
                "-m",
                "note on main",
                &main_sha,
            ],
        );
        git_run(
            &runner,
            &repo_dir,
            ["checkout", "--orphan", "hidden-orphan"],
        );
        let custom_commit = commit_file(&runner, &repo_dir, "x.txt", "x\n", "custom namespace");
        git_run(
            &runner,
            &repo_dir,
            ["update-ref", "refs/custom/hidden", &custom_commit],
        );
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        git_run(&runner, &repo_dir, ["branch", "-D", "hidden-orphan"]);

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("snapshot");
        let hashes: Vec<&str> = snapshot
            .history
            .commits
            .iter()
            .map(|commit| commit.hash.as_str())
            .collect();
        assert_eq!(hashes, vec![main_sha.as_str()]);
    }

    #[test]
    fn remote_tracking_refs_and_unusual_ref_names_against_local_bare_remote() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let bare_dir = temp.path().join("remote.git");
        fs::create_dir_all(&bare_dir).expect("create bare dir");
        git_run(&runner, &bare_dir, ["init", "--bare", "-b", "main"]);

        let repo_dir = temp.path().join("repo");
        init_empty_repo(&runner, &repo_dir);
        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "initial");

        for (name, url) in [("origin", &bare_dir), ("team/upstream", &bare_dir)] {
            git_run(
                &runner,
                &repo_dir,
                ["remote", "add", name, &url.to_string_lossy()],
            );
        }
        git_run(&runner, &repo_dir, ["push", "-u", "origin", "main"]);
        git_run(&runner, &repo_dir, ["checkout", "-b", "topic/nested"]);
        let c2 = commit_file(&runner, &repo_dir, "b.txt", "2\n", "topic commit");
        git_run(&runner, &repo_dir, ["push", "origin", "topic/nested"]);
        git_run(&runner, &repo_dir, ["checkout", "main"]);
        git_run(&runner, &repo_dir, ["branch", "-D", "topic/nested"]);

        git_run(&runner, &repo_dir, ["fetch", "team/upstream"]);
        for remote in ["origin", "team/upstream"] {
            git_run(&runner, &repo_dir, ["remote", "set-head", remote, "main"]);
        }

        // Unusual ref names.
        for unusual in ["feature/nested/branch", "fix/café-α", "user@org/topic"] {
            git_run(&runner, &repo_dir, ["branch", unusual, "main"]);
        }
        create_lightweight_tag(&runner, &repo_dir, "v1.0.0-rc.1+build.42", "main");

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("snapshot");
        let main_branch = snapshot
            .refs
            .local_branches
            .iter()
            .find(|branch| branch.name == "main")
            .expect("main branch present");
        assert_eq!(
            main_branch.upstream,
            Some(BranchUpstream {
                ref_name: "refs/remotes/origin/main".to_owned(),
                short_name: "origin/main".to_owned(),
                remote_name: Some("origin".to_owned()),
                remote_ref: Some("refs/heads/main".to_owned()),
            })
        );

        assert!(snapshot.refs.remote_branches.contains(&RemoteBranchRef {
            name: "origin/main".to_owned(),
            ref_name: "refs/remotes/origin/main".to_owned(),
            remote: "origin".to_owned(),
            branch: "main".to_owned(),
            target: c1.clone(),
            is_default: true,
            is_lossy_name: false,
        }));
        assert!(snapshot.refs.remote_branches.contains(&RemoteBranchRef {
            name: "team/upstream/main".to_owned(),
            ref_name: "refs/remotes/team/upstream/main".to_owned(),
            remote: "team/upstream".to_owned(),
            branch: "main".to_owned(),
            target: c1,
            is_default: true,
            is_lossy_name: false,
        }));
        assert!(snapshot.refs.remote_branches.contains(&RemoteBranchRef {
            name: "team/upstream/topic/nested".to_owned(),
            ref_name: "refs/remotes/team/upstream/topic/nested".to_owned(),
            remote: "team/upstream".to_owned(),
            branch: "topic/nested".to_owned(),
            target: c2,
            is_default: false,
            is_lossy_name: false,
        }));
        assert!(
            !snapshot
                .refs
                .remote_branches
                .iter()
                .any(|remote| remote.branch == "HEAD")
        );

        let local_names: Vec<&str> = snapshot
            .refs
            .local_branches
            .iter()
            .map(|branch| branch.name.as_str())
            .collect();
        assert!(local_names.contains(&"feature/nested/branch"));
        assert!(local_names.contains(&"fix/café-α"));
        assert!(local_names.contains(&"user@org/topic"));
        assert!(
            snapshot
                .refs
                .tags
                .iter()
                .any(|tag| tag.name == "v1.0.0-rc.1+build.42")
        );
    }

    fn add_detached_worktree(runner: &ProcessRunner, repo_dir: &Path, wt_dir: &Path, base: &str) {
        git_run(
            runner,
            repo_dir,
            [
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "--detach",
                &wt_dir.to_string_lossy(),
                base,
            ],
        );
    }

    #[test]
    fn detached_head_detached_worktree_missing_worktree_and_orphaned_stash_base() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("repo");
        init_empty_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");

        // Create a stash whose base commit is on NO branch or tag.
        git_run(&runner, &repo_dir, ["checkout", "--detach", &c1]);
        let stash_base = commit_file(&runner, &repo_dir, "a.txt", "stash-base\n", "stash base");
        fs::write(repo_dir.join("a.txt"), "dirty\n").expect("dirty file");
        fs::write(repo_dir.join("untracked.txt"), "u\n").expect("untracked file");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "stash",
                "push",
                "-u",
                "-m",
                "wip on detached base",
            ],
        );

        // Make current HEAD detached on its own commit not pointed to by any branch.
        git_run(&runner, &repo_dir, ["checkout", "--detach", &c1]);
        let detached_head_commit = commit_file(
            &runner,
            &repo_dir,
            "d.txt",
            "detached\n",
            "detached head commit",
        );

        // Create a second worktree with a detached HEAD whose commit is on no branch.
        let wt_detached_dir = temp.path().join("wt-detached");
        add_detached_worktree(&runner, &repo_dir, &wt_detached_dir, &c1);
        let wt_detached_commit = commit_file(
            &runner,
            &wt_detached_dir,
            "wt.txt",
            "wt\n",
            "worktree detached commit",
        );

        // Create a third worktree and delete its directory so git marks it prunable/missing.
        let wt_missing_dir = temp.path().join("wt-missing");
        add_detached_worktree(&runner, &repo_dir, &wt_missing_dir, &c1);
        fs::remove_dir_all(&wt_missing_dir).expect("remove missing worktree dir");

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("snapshot");
        assert_eq!(
            snapshot.refs.head,
            HeadState::Detached {
                commit: detached_head_commit.clone(),
            }
        );

        let hashes: Vec<&str> = snapshot
            .history
            .commits
            .iter()
            .map(|commit| commit.hash.as_str())
            .collect();
        assert!(hashes.contains(&c1.as_str()));
        assert!(hashes.contains(&detached_head_commit.as_str()));
        assert!(hashes.contains(&wt_detached_commit.as_str()));
        assert!(hashes.contains(&stash_base.as_str()));

        // The stash object itself must NOT appear as a commit in history.
        let stash_tip = git_run(&runner, &repo_dir, ["rev-parse", "refs/stash"]);
        assert!(!hashes.contains(&stash_tip.as_str()));
        assert_eq!(snapshot.stashes.len(), 1);
        assert_eq!(snapshot.stashes[0].hash, stash_tip);
        assert_eq!(snapshot.stashes[0].base_commit, stash_base);
        assert!(snapshot.stashes[0].message.contains("wip on detached base"));

        let main_wt = snapshot
            .worktrees
            .iter()
            .find(|wt| wt.name == "repo")
            .expect("main worktree");
        assert!(main_wt.is_current);
        assert!(main_wt.is_detached);
        assert!(!main_wt.is_missing);

        let detached_wt = snapshot
            .worktrees
            .iter()
            .find(|wt| wt.name == "wt-detached")
            .expect("detached worktree");
        assert!(!detached_wt.is_current);
        assert!(detached_wt.is_detached);
        assert_eq!(
            detached_wt.head.as_deref(),
            Some(wt_detached_commit.as_str())
        );

        let missing_wt = snapshot
            .worktrees
            .iter()
            .find(|wt| wt.name == "wt-missing")
            .expect("missing worktree");
        assert!(missing_wt.is_missing);
        assert!(missing_wt.missing_reason.is_some());
    }

    #[test]
    fn paging_returns_every_commit_once_across_pages_and_handles_exact_multiples() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("paged");
        init_empty_repo(&runner, &repo_dir);

        for i in 1..=6 {
            commit_file(
                &runner,
                &repo_dir,
                "f.txt",
                &format!("{i}\n"),
                &format!("c{i}"),
            );
        }

        // Extra commit in detached worktree so paging also proves extra tips remain consistent.
        let wt_dir = temp.path().join("wt");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "--detach",
                &wt_dir.to_string_lossy(),
                "main",
            ],
        );
        commit_file(&runner, &wt_dir, "wt.txt", "wt\n", "wt7");

        let full = read_graph_snapshot(&runner, &repo_dir, Some(50)).expect("full snapshot");
        assert_eq!(full.history.commits.len(), 7);
        assert!(!full.history.has_more);
        assert_eq!(full.history.next_offset, None);

        // Non-exact multiple: 7 commits with page size 3 -> 3, 3, 1.
        let page0 = read_graph_snapshot(&runner, &repo_dir, Some(3)).expect("page 0");
        assert_eq!(page0.history.commits.len(), 3);
        assert!(page0.history.has_more);
        assert_eq!(page0.history.next_offset, Some(3));

        let page1 = read_history_page_for_repo(&runner, &repo_dir, 3, Some(3)).expect("page 1");
        assert_eq!(page1.commits.len(), 3);
        assert!(page1.has_more);
        assert_eq!(page1.next_offset, Some(6));

        let page2 = read_history_page_for_repo(&runner, &repo_dir, 6, Some(3)).expect("page 2");
        assert_eq!(page2.commits.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.next_offset, None);

        let mut paged_all = Vec::new();
        paged_all.extend(page0.history.commits);
        paged_all.extend(page1.commits);
        paged_all.extend(page2.commits);
        assert_eq!(paged_all, full.history.commits);

        // Exact multiple: 7 commits + 2 more = 9 commits with page size 3 -> 3, 3, 3 (has_more=false).
        commit_file(&runner, &repo_dir, "f.txt", "8\n", "c8");
        commit_file(&runner, &repo_dir, "f.txt", "9\n", "c9");
        let p0 = read_history_page_for_repo(&runner, &repo_dir, 0, Some(3)).expect("exact p0");
        let p1 = read_history_page_for_repo(&runner, &repo_dir, 3, Some(3)).expect("exact p1");
        let p2 = read_history_page_for_repo(&runner, &repo_dir, 6, Some(3)).expect("exact p2");
        assert!(p0.has_more);
        assert!(p1.has_more);
        assert!(!p2.has_more);
        assert_eq!(p2.next_offset, None);
        assert_eq!(p0.commits.len() + p1.commits.len() + p2.commits.len(), 9);

        // Page size 0 and oversized page sizes must fail cleanly.
        assert!(read_graph_snapshot(&runner, &repo_dir, Some(0)).is_err());
        assert!(
            read_graph_snapshot(&runner, &repo_dir, Some(DEFAULT_HISTORY_PAGE_SIZE + 1)).is_err()
        );
        assert!(
            read_history_page_for_repo(&runner, &repo_dir, 0, Some(DEFAULT_HISTORY_PAGE_SIZE + 1))
                .is_err()
        );
    }

    #[test]
    fn utf16le_log_output_encoding_does_not_corrupt_history_or_stash_bases() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("encoded");
        init_empty_repo(&runner, &repo_dir);

        let root_sha = commit_file(&runner, &repo_dir, "root.txt", "root\n", "root");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "core.hooksPath=/dev/null",
                "checkout",
                "--detach",
                &root_sha,
            ],
        );

        fs::write(repo_dir.join("a.txt"), "1\n").expect("write file");
        git_run(&runner, &repo_dir, ["add", "a.txt"]);
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "i18n.commitEncoding=UTF-8",
                "-c",
                "user.name=René Descartes",
                "-c",
                "user.email=rene@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "café α",
            ],
        );
        let stash_base_sha = git_run(&runner, &repo_dir, ["rev-parse", "HEAD"]);
        fs::write(repo_dir.join("a.txt"), "2\n").expect("modify file");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=René Descartes",
                "-c",
                "user.email=rene@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "stash",
                "push",
                "-m",
                "wip",
            ],
        );
        // Move HEAD back to `main` so `stash_base_sha` is reachable ONLY via the stash base.
        git_run(
            &runner,
            &repo_dir,
            ["-c", "core.hooksPath=/dev/null", "checkout", "main"],
        );
        git_run(
            &runner,
            &repo_dir,
            ["config", "i18n.logOutputEncoding", "UTF-16LE"],
        );

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None).expect("utf16le snapshot");
        let stash_base_commit = snapshot
            .history
            .commits
            .iter()
            .find(|commit| commit.hash == stash_base_sha)
            .expect("detached stash base must be resolved despite UTF-16LE output encoding");
        assert_eq!(stash_base_commit.author_name, "René Descartes");
        assert_eq!(stash_base_commit.subject, "café α");
    }

    #[test]
    fn separate_git_dir_checkout_identifies_current_worktree() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("cache\ncache");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "initial");

        let linked_dir = checkout_dir.join("cache");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");
        let primary_snapshot = read_graph_snapshot(&runner, &canonical_checkout, None)
            .expect("separate git dir snapshot from primary checkout");
        assert_eq!(primary_snapshot.worktrees.len(), 2);
        assert_eq!(
            primary_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_checkout.to_string_lossy().as_ref())
        );
        assert_eq!(primary_snapshot.worktrees[0].name, "checkout");
        assert_eq!(
            primary_snapshot.worktrees[0].head.as_deref(),
            Some(c1.as_str())
        );
        assert!(primary_snapshot.worktrees[0].is_current);
        assert_eq!(
            primary_snapshot.worktrees[1].path.as_deref(),
            Some(canonical_linked.to_string_lossy().as_ref())
        );
        assert!(!primary_snapshot.worktrees[1].is_current);

        // From a linked checkout without `core.worktree`, never return `meta_dir` as openable.
        let linked_snapshot = read_graph_snapshot(&runner, &canonical_linked, None)
            .expect("separate git dir snapshot from linked checkout");
        assert_eq!(linked_snapshot.worktrees.len(), 2);
        assert_eq!(linked_snapshot.worktrees[0].path, None);
        assert!(!linked_snapshot.worktrees[0].is_current);
        assert_eq!(
            linked_snapshot.worktrees[1].path.as_deref(),
            Some(canonical_linked.to_string_lossy().as_ref())
        );
        assert!(linked_snapshot.worktrees[1].is_current);

        // When `core.worktree` is configured (e.g. submodules), linked checkouts resolve primary too.
        git_run(
            &runner,
            &canonical_linked,
            [
                "config",
                "core.worktree",
                &canonical_checkout.to_string_lossy(),
            ],
        );
        let configured_snapshot = read_graph_snapshot(&runner, &canonical_linked, None)
            .expect("separate git dir snapshot with core.worktree");
        assert_eq!(
            configured_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_checkout.to_string_lossy().as_ref())
        );
        assert!(!configured_snapshot.worktrees[0].is_current);
        assert!(configured_snapshot.worktrees[1].is_current);
    }

    #[test]
    fn separate_git_dir_worktree_config_stale_path_and_shared_gitdir() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "initial");

        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");

        // 1. `extensions.worktreeConfig=yes` and `include.path` inside `config.worktree` resolve primary.
        git_run(
            &runner,
            &canonical_checkout,
            ["config", "extensions.worktreeConfig", "yes"],
        );
        let inc_path = temp.path().join("primary-worktree.inc");
        fs::write(
            &inc_path,
            format!("[core]\n\tworktree = {}\n", canonical_checkout.display()),
        )
        .expect("write include file");
        git_run(
            &runner,
            &canonical_checkout,
            [
                "config",
                "--worktree",
                "include.path",
                &inc_path.to_string_lossy(),
            ],
        );
        let wt_cfg_snapshot =
            read_graph_snapshot(&runner, &canonical_linked, None).expect("worktreeConfig snapshot");
        assert_eq!(
            wt_cfg_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_checkout.to_string_lossy().as_ref())
        );

        // 2. Stale `core.worktree` pointing to a DIFFERENT repository must resolve to `None`.
        let other_repo = temp.path().join("other-repo");
        init_empty_repo(&runner, &other_repo);
        let canonical_other = fs::canonicalize(&other_repo).expect("canonical other");
        git_run(
            &runner,
            &canonical_checkout,
            ["config", "--worktree", "--unset", "include.path"],
        );
        git_run(
            &runner,
            &canonical_checkout,
            [
                "config",
                "--worktree",
                "core.worktree",
                &canonical_other.to_string_lossy(),
            ],
        );
        let stale_snapshot =
            read_graph_snapshot(&runner, &canonical_linked, None).expect("stale core.worktree");
        assert_eq!(stale_snapshot.worktrees[0].path, None);

        // 3. Inaccessible `core.worktree` candidate must not fail linked-worktree snapshot reads.
        {
            use std::os::unix::fs::PermissionsExt;

            let blocked_dir = temp.path().join("blocked-dir");
            fs::create_dir_all(&blocked_dir).expect("create blocked dir");
            let canonical_blocked = fs::canonicalize(&blocked_dir).expect("canonical blocked");
            let mut perms = fs::metadata(&canonical_blocked)
                .expect("stat blocked")
                .permissions();
            perms.set_mode(0o000);
            fs::set_permissions(&canonical_blocked, perms).expect("chmod 000");

            git_run(
                &runner,
                &canonical_checkout,
                [
                    "config",
                    "--worktree",
                    "core.worktree",
                    &canonical_blocked.to_string_lossy(),
                ],
            );
            let blocked_result = read_graph_snapshot(&runner, &canonical_linked, None);

            let mut restore = fs::metadata(&canonical_blocked)
                .expect("stat blocked")
                .permissions();
            restore.set_mode(0o755);
            fs::set_permissions(&canonical_blocked, restore).expect("restore 755");

            let blocked_snapshot =
                blocked_result.expect("inaccessible primary must not abort read");
            assert_eq!(blocked_snapshot.worktrees[0].path, None);
            assert_eq!(blocked_snapshot.history.commits.len(), 1);
        }
    }

    #[test]
    fn shared_gitdir_dot_keeps_path_and_is_current() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let shared_dir = temp.path().join("shared");
        init_empty_repo(&runner, &shared_dir);
        let shared_git = shared_dir.join(".git");
        for entry in fs::read_dir(&shared_git).expect("read .git") {
            let entry = entry.expect("dir entry");
            fs::rename(entry.path(), shared_dir.join(entry.file_name())).expect("move git entry");
        }
        fs::remove_dir(&shared_git).expect("remove empty .git dir");
        fs::write(&shared_git, "gitdir: .\n").expect("write gitdir: .");
        commit_file(&runner, &shared_dir, "s.txt", "1\n", "shared");
        let canonical_shared = fs::canonicalize(&shared_dir).expect("canonical shared");
        let shared_snapshot =
            read_graph_snapshot(&runner, &canonical_shared, None).expect("gitdir: . snapshot");
        assert_eq!(shared_snapshot.worktrees.len(), 1);
        assert_eq!(
            shared_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_shared.to_string_lossy().as_ref())
        );
        assert!(shared_snapshot.worktrees[0].is_current);
    }

    #[test]
    fn linked_worktree_ignores_primary_only_include_if_and_honors_safe_bare_explicit() {
        use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
        use std::os::unix::fs::PermissionsExt;

        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");

        // 1. Standard primary + linked worktree where primary has a malformed `includeIf.gitdir:<meta>`.
        let primary_dir = temp.path().join("primary");
        init_empty_repo(&runner, &primary_dir);
        let c1 = commit_file(&runner, &primary_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &primary_dir, &linked_dir, &c1);

        let canonical_primary = fs::canonicalize(&primary_dir).expect("canonical primary");
        let primary_git_dir = fs::canonicalize(primary_dir.join(".git")).expect("primary git dir");
        let bad_cfg = temp.path().join("primary-only-bad.cfg");
        fs::write(&bad_cfg, "[broken section\n").expect("write malformed cfg");
        git_run(
            &runner,
            &primary_dir,
            [
                "config",
                &format!("includeIf.gitdir:{}.path", primary_git_dir.display()),
                &bad_cfg.to_string_lossy(),
            ],
        );

        let linked_snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("linked worktree must not read primary-only includeIf");
        assert_eq!(linked_snapshot.worktrees.len(), 2);
        assert_eq!(
            linked_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_primary.to_string_lossy().as_ref())
        );

        // 2. `safe.bareRepository=explicit` with `--separate-git-dir` + `core.worktree` read from linked.
        let sep_checkout = temp.path().join("sep-checkout");
        let sep_meta = temp.path().join("sep-meta.git");
        fs::create_dir_all(&sep_checkout).expect("create sep checkout");
        git_run(
            &runner,
            &sep_checkout,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &sep_meta.to_string_lossy(),
            ],
        );
        let c2 = commit_file(&runner, &sep_checkout, "a.txt", "1\n", "c2");
        let sep_linked = temp.path().join("sep-linked");
        add_detached_worktree(&runner, &sep_checkout, &sep_linked, &c2);
        let canonical_sep = fs::canonicalize(&sep_checkout).expect("canonical sep");
        git_run(
            &runner,
            &sep_checkout,
            ["config", "core.worktree", &canonical_sep.to_string_lossy()],
        );

        let real_git = runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("real git");
        let quoted_real_git = {
            use std::os::unix::ffi::OsStrExt;
            let mut out = Vec::from(b"'");
            for &byte in real_git.as_os_str().as_bytes() {
                if byte == b'\'' {
                    out.extend_from_slice(b"'\\''");
                } else {
                    out.push(byte);
                }
            }
            out.push(b'\'');
            out
        };
        let mut wrapper_bytes = Vec::from(b"#!/bin/sh\nexec ");
        wrapper_bytes.extend_from_slice(&quoted_real_git);
        wrapper_bytes.extend_from_slice(b" -c safe.bareRepository=explicit \"$@\"\n");
        let wrapper_git = temp.path().join("git-explicit");
        fs::write(&wrapper_git, wrapper_bytes).expect("write wrapper");
        let mut perms = fs::metadata(&wrapper_git).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&wrapper_git, perms).expect("chmod");

        let explicit_runner = ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            runner.shell_env().path().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(wrapper_git),
                gh: None,
                paradev: None,
            },
        )));
        let explicit_snapshot = read_graph_snapshot(&explicit_runner, &sep_linked, None)
            .expect("safe.bareRepository=explicit snapshot");
        assert_eq!(
            explicit_snapshot.worktrees[0].path.as_deref(),
            Some(canonical_sep.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn stale_relative_core_worktree_leaves_primary_unresolved() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        git_run(
            &runner,
            &checkout_dir,
            ["config", "core.worktree", "../missing-dir"],
        );

        let snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("stale relative core.worktree must not abort linked snapshot");
        assert_eq!(snapshot.worktrees[0].path, None);
        assert_eq!(snapshot.history.commits.len(), 1);
    }

    #[test]
    fn malformed_primary_worktree_config_surfaces_error() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        git_run(
            &runner,
            &linked_dir,
            ["config", "extensions.worktreeConfig", "yes"],
        );
        let canonical_meta = fs::canonicalize(&meta_dir).expect("canonical meta dir");
        let broken_include = temp.path().join("broken.cfg");
        fs::write(&broken_include, "[broken section\n").expect("write malformed include");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"gitdir:{}\"]\n\tpath = {}\n",
                canonical_meta.display(),
                broken_include.display()
            ),
        )
        .expect("write primary config.worktree");

        // `git worktree list` succeeds here, so failure must come from our primary config probe.
        git_run(
            &runner,
            &linked_dir,
            ["worktree", "list", "--porcelain", "-z"],
        );
        let err = read_graph_snapshot(&runner, &linked_dir, None)
            .expect_err("malformed primary include must preserve git error");
        assert!(
            err.output.contains("broken.cfg"),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn primary_worktree_include_if_and_linked_config_shadows() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_meta = fs::canonicalize(&meta_dir).expect("canonical meta");
        git_run(
            &runner,
            &linked_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        git_run(
            &runner,
            &linked_dir,
            [
                "config",
                "--worktree",
                "extensions.worktreeConfig",
                "not-a-bool",
            ],
        );
        git_run(
            &runner,
            &linked_dir,
            [
                "config",
                "--worktree",
                "core.worktree",
                &linked_dir.to_string_lossy(),
            ],
        );
        git_run(
            &runner,
            &linked_dir,
            [
                "config",
                "core.worktree",
                &canonical_checkout.to_string_lossy(),
            ],
        );

        let shared_snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("linked shadows must not block or override shared primary config");
        assert_eq!(
            shared_snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );

        git_run(&runner, &linked_dir, ["config", "--unset", "core.worktree"]);
        let primary_include = temp.path().join("primary.cfg");
        fs::write(
            &primary_include,
            format!("[core]\n\tworktree = {}\n", canonical_checkout.display()),
        )
        .expect("write primary include");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"gitdir:{}\"]\n\tpath = {}\n",
                canonical_meta.display(),
                primary_include.display()
            ),
        )
        .expect("write primary includeIf");

        let include_snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("primary gitdir includeIf must resolve primary checkout");
        assert_eq!(
            include_snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );
    }

    fn shell_single_quote(path: &Path) -> Vec<u8> {
        use std::os::unix::ffi::OsStrExt;
        let mut out = Vec::from(b"'");
        for &byte in path.as_os_str().as_bytes() {
            if byte == b'\'' {
                out.extend_from_slice(b"'\\''");
            } else {
                out.push(byte);
            }
        }
        out.push(b'\'');
        out
    }

    fn runner_with_git_env_wrapper(
        dir: &Path,
        base_runner: &ProcessRunner,
        name: &str,
        env_assignments: &[(&str, &Path)],
    ) -> ProcessRunner {
        use crate::shell_env::{PathSource, ResolvedExecutables, ShellEnv};
        use std::os::unix::fs::PermissionsExt;

        let real_git = base_runner
            .shell_env()
            .executable(ExecutableKind::Git)
            .expect("real git");
        let mut script = Vec::from(b"#!/bin/sh\n");
        for (key, value) in env_assignments {
            script.extend_from_slice(b"export ");
            script.extend_from_slice(key.as_bytes());
            script.push(b'=');
            script.extend_from_slice(&shell_single_quote(value));
            script.push(b'\n');
        }
        script.extend_from_slice(b"exec ");
        script.extend_from_slice(&shell_single_quote(real_git));
        script.extend_from_slice(b" \"$@\"\n");

        let wrapper_git = dir.join(name);
        fs::write(&wrapper_git, script).expect("write git wrapper");
        let mut perms = fs::metadata(&wrapper_git).expect("stat").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&wrapper_git, perms).expect("chmod");

        ProcessRunner::new(Arc::new(ShellEnv::with_executables(
            base_runner.shell_env().path().to_os_string(),
            PathSource::LoginShell,
            ResolvedExecutables {
                git: Some(wrapper_git),
                gh: None,
                paradev: None,
            },
        )))
    }

    #[test]
    fn checkout_scoped_safe_directory_preserves_primary_config_and_rejects_untrusted() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");
        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        git_run(
            &runner,
            &checkout_dir,
            [
                "config",
                "--worktree",
                "core.worktree",
                &canonical_checkout.to_string_lossy(),
            ],
        );

        let global_cfg = temp.path().join("global.cfg");
        fs::write(
            &global_cfg,
            format!(
                "[safe]\n\tdirectory = {}\n\tdirectory = {}\n",
                canonical_linked.display(),
                canonical_checkout.display()
            ),
        )
        .expect("write safe directories");
        let wrapped_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-checkout-safe",
            &[
                ("GIT_CONFIG_GLOBAL", &global_cfg),
                ("GIT_CONFIG_NOSYSTEM", Path::new("1")),
                ("GIT_TEST_ASSUME_DIFFERENT_OWNER", Path::new("1")),
                ("LC_ALL", Path::new("fr_FR.UTF-8")),
            ],
        );

        let trusted_snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("checkout-scoped safe.directory must resolve primary checkout");
        assert_eq!(
            trusted_snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );

        fs::write(
            &global_cfg,
            format!("[safe]\n\tdirectory = {}\n", canonical_linked.display()),
        )
        .expect("restrict safe.directory to linked only");
        let untrusted_snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("untrusted primary checkout must stay unresolved without aborting");
        assert_eq!(untrusted_snapshot.worktrees[0].path, None);
    }

    #[test]
    fn checkout_scoped_fallback_uses_primary_context_and_ignores_included_worktree_ext() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        git_run(
            &runner,
            &checkout_dir,
            [
                "worktree",
                "add",
                "-b",
                "feature",
                &linked_dir.to_string_lossy(),
            ],
        );

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");
        let ext_include = temp.path().join("ext.cfg");
        fs::write(&ext_include, "[extensions]\n\tworktreeConfig = true\n")
            .expect("write included extensions");
        git_run(
            &runner,
            &checkout_dir,
            ["config", "include.path", &ext_include.to_string_lossy()],
        );
        git_run(
            &runner,
            &checkout_dir,
            [
                "config",
                "core.worktree",
                &canonical_checkout.to_string_lossy(),
            ],
        );
        fs::write(
            meta_dir.join("config.worktree"),
            format!("[core]\n\tworktree = {}\n", canonical_linked.display()),
        )
        .expect("write stale primary config.worktree");

        let global_cfg = temp.path().join("global.cfg");
        fs::write(
            &global_cfg,
            format!(
                "[safe]\n\tdirectory = {}\n\tdirectory = {}\n",
                canonical_linked.display(),
                canonical_checkout.display()
            ),
        )
        .expect("write safe directories");
        let wrapped_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-checkout-fallback-ctx",
            &[
                ("GIT_CONFIG_GLOBAL", &global_cfg),
                ("GIT_CONFIG_NOSYSTEM", Path::new("1")),
                ("GIT_TEST_ASSUME_DIFFERENT_OWNER", Path::new("1")),
            ],
        );

        let snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("fallback must ignore included extensions.worktreeConfig");
        assert_eq!(
            snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );
    }

    #[test]
    fn checkout_scoped_fallback_evaluates_primary_branch_and_stays_usable() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        git_run(
            &runner,
            &checkout_dir,
            [
                "worktree",
                "add",
                "-b",
                "feature",
                &linked_dir.to_string_lossy(),
            ],
        );

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");
        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        let bad_feature_include = temp.path().join("feature.cfg");
        fs::write(&bad_feature_include, "[unfinished section\n").expect("write bad include");
        let good_main_include = temp.path().join("main.cfg");
        fs::write(
            &good_main_include,
            format!("[core]\n\tworktree = {}\n", canonical_checkout.display()),
        )
        .expect("write primary main include");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"onbranch:feature\"]\n\tpath = {}\n[includeIf \"onbranch:main\"]\n\tpath = {}\n",
                bad_feature_include.display(),
                good_main_include.display()
            ),
        )
        .expect("write primary config.worktree includes");

        let global_cfg = temp.path().join("global.cfg");
        fs::write(
            &global_cfg,
            format!(
                "[safe]\n\tdirectory = {}\n\tdirectory = {}\n",
                canonical_linked.display(),
                canonical_checkout.display()
            ),
        )
        .expect("write safe directories");
        let wrapped_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-checkout-fallback-branch",
            &[
                ("GIT_CONFIG_GLOBAL", &global_cfg),
                ("GIT_CONFIG_NOSYSTEM", Path::new("1")),
                ("GIT_TEST_ASSUME_DIFFERENT_OWNER", Path::new("1")),
            ],
        );

        let snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("fallback must evaluate onbranch against primary HEAD");
        assert_eq!(
            snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );

        // When only `linked` is trusted and a primary-only include errors, keep linked usable.
        fs::write(
            &global_cfg,
            format!("[safe]\n\tdirectory = {}\n", canonical_linked.display()),
        )
        .expect("restrict trust to linked only");
        fs::write(&good_main_include, "[unfinished primary include\n")
            .expect("break primary-only include");
        let fallback_error_snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("untrusted primary config error must leave linked snapshot usable");
        assert_eq!(fallback_error_snapshot.worktrees[0].path, None);
    }

    #[test]
    fn inherited_git_config_env_does_not_abort_or_shadow_primary_worktree() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let extra_cfg = temp.path().join("inherited.cfg");
        fs::write(
            &extra_cfg,
            format!("[core]\n\tworktree = {}\n", linked_dir.display()),
        )
        .expect("write inherited GIT_CONFIG");
        let wrapped_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-inherited-cfg",
            &[("GIT_CONFIG", &extra_cfg)],
        );

        // Unset in repository: inherited `GIT_CONFIG` must neither abort (exit 129) nor supply a path.
        let unset_snapshot = read_graph_snapshot(&wrapped_runner, &linked_dir, None)
            .expect("inherited GIT_CONFIG must not abort graph read");
        assert_eq!(unset_snapshot.worktrees[0].path, None);

        // Set in shared repository config: fallback must still resolve `checkout_dir`.
        git_run(
            &runner,
            &checkout_dir,
            [
                "config",
                "core.worktree",
                &canonical_checkout.to_string_lossy(),
            ],
        );
        let set_snapshot = read_graph_snapshot(&wrapped_runner, &linked_dir, None)
            .expect("inherited GIT_CONFIG must still allow repository core.worktree resolution");
        assert_eq!(
            set_snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );

        // Trusted metadata with symlink HEAD to packed ref and malformed primary include
        // must surface its config error via Stage 1.
        git_run(&runner, &linked_dir, ["pack-refs", "--all"]);
        let head_path = meta_dir.join("HEAD");
        fs::remove_file(&head_path).expect("remove regular HEAD");
        std::os::unix::fs::symlink("refs/heads/main", &head_path).expect("symlink packed HEAD");
        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        let broken_include = temp.path().join("trusted-broken.cfg");
        fs::write(&broken_include, "[broken section\n").expect("write broken include");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"onbranch:main\"]\n\tpath = {}\n",
                broken_include.display()
            ),
        )
        .expect("write primary config.worktree");
        let err = read_graph_snapshot(&wrapped_runner, &linked_dir, None)
            .expect_err("trusted primary config error must surface on symlink packed HEAD");
        assert!(
            err.output.contains("trusted-broken.cfg"),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn untrusted_primary_with_git_config_and_malformed_include_keeps_linked_usable() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        git_run(
            &runner,
            &checkout_dir,
            [
                "worktree",
                "add",
                "-b",
                "feature",
                &linked_dir.to_string_lossy(),
            ],
        );

        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        let broken_include = temp.path().join("untrusted-broken.cfg");
        fs::write(&broken_include, "[broken section\n").expect("write broken include");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"onbranch:main\"]\n\tpath = {}\n",
                broken_include.display()
            ),
        )
        .expect("write primary config.worktree");

        let canonical_linked = fs::canonicalize(&linked_dir).expect("canonical linked");
        let global_cfg = temp.path().join("global.cfg");
        fs::write(
            &global_cfg,
            format!(
                "[safe]\n\tdirectory = {}\n[patchid]\n\tverbatim = not-a-bool\n",
                canonical_linked.display()
            ),
        )
        .expect("write linked-only safe.directory");
        let alternate_cfg = temp.path().join("alternate.cfg");
        fs::write(&alternate_cfg, "").expect("write empty GIT_CONFIG");
        let wrapped_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-untrusted-with-git-config",
            &[
                ("GIT_CONFIG", &alternate_cfg),
                ("GIT_CONFIG_GLOBAL", &global_cfg),
                ("GIT_CONFIG_NOSYSTEM", Path::new("1")),
                ("GIT_TEST_ASSUME_DIFFERENT_OWNER", Path::new("1")),
            ],
        );

        let snapshot = read_graph_snapshot(&wrapped_runner, &canonical_linked, None)
            .expect("untrusted primary error under GIT_CONFIG must leave linked usable");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.worktrees[0].path, None);
    }

    #[test]
    fn missing_primary_head_keeps_linked_graph_readable() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        fs::rename(meta_dir.join("HEAD"), meta_dir.join("HEAD.saved"))
            .expect("remove primary HEAD");

        let snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("missing primary HEAD must keep linked graph readable");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.worktrees[0].path, None);
    }

    #[test]
    fn invalid_primary_diff_config_does_not_abort_linked_graph() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = temp.path().join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        git_run(
            &runner,
            &checkout_dir,
            ["config", "--worktree", "diff.algorithm", "unrecognized"],
        );
        git_run(
            &runner,
            &checkout_dir,
            ["config", "--worktree", "patchid.verbatim", "not-a-bool"],
        );

        let snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("primary-only invalid diff/patchid config must not abort linked graph");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.worktrees[0].path, None);

        let alt_cfg = temp.path().join("alt.cfg");
        fs::write(&alt_cfg, "").expect("write empty GIT_CONFIG");
        let shim_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-diff-patchid-shim",
            &[("GIT_CONFIG", &alt_cfg)],
        );
        let shim_snapshot = read_graph_snapshot(&shim_runner, &linked_dir, None)
            .expect("invalid primary diff/patchid config must not abort under GIT_CONFIG shim");
        assert_eq!(shim_snapshot.history.commits.len(), 1);
        assert_eq!(shim_snapshot.worktrees[0].path, None);
    }

    #[test]
    fn missing_primary_head_inside_enclosing_repo_does_not_inherit_parent_errors() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let enclosing_dir = temp.path().join("enclosing");
        init_empty_repo(&runner, &enclosing_dir);
        let parent_broken = temp.path().join("parent-broken.cfg");
        fs::write(&parent_broken, "[broken section\n").expect("write parent broken cfg");
        git_run(
            &runner,
            &enclosing_dir,
            [
                "config",
                "includeIf.onbranch:main.path",
                &parent_broken.to_string_lossy(),
            ],
        );

        let checkout_dir = temp.path().join("checkout");
        let meta_dir = enclosing_dir.join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);
        fs::rename(meta_dir.join("HEAD"), meta_dir.join("HEAD.saved"))
            .expect("remove primary HEAD");

        let snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("missing primary HEAD inside enclosing repo must stay bounded");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.worktrees[0].path, None);
    }

    #[test]
    fn colon_parent_with_missing_primary_head_and_failed_fallback_stays_bounded() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let enclosing_dir = temp.path().join("enclosing");
        init_empty_repo(&runner, &enclosing_dir);
        let parent_broken = temp.path().join("parent-broken.cfg");
        fs::write(&parent_broken, "[broken section\n").expect("write parent broken cfg");
        git_run(
            &runner,
            &enclosing_dir,
            [
                "config",
                "includeIf.onbranch:main.path",
                &parent_broken.to_string_lossy(),
            ],
        );

        let colon_parent = enclosing_dir.join("dir:colon");
        fs::create_dir_all(&colon_parent).expect("create colon parent");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = colon_parent.join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        let primary_broken = temp.path().join("primary-broken.cfg");
        fs::write(&primary_broken, "[broken section\n").expect("write primary broken cfg");
        fs::write(
            meta_dir.join("config.worktree"),
            format!("[include]\n\tpath = {}\n", primary_broken.display()),
        )
        .expect("write primary config.worktree");
        fs::rename(meta_dir.join("HEAD"), meta_dir.join("HEAD.saved"))
            .expect("remove primary HEAD");

        let alt_cfg = temp.path().join("alt.cfg");
        fs::write(&alt_cfg, "").expect("write empty GIT_CONFIG");
        let shim_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-colon-ceiling-shim",
            &[("GIT_CONFIG", &alt_cfg)],
        );
        let snapshot = read_graph_snapshot(&shim_runner, &linked_dir, None)
            .expect("colon ceiling parent must skip discovery probe without climbing");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.worktrees[0].path, None);
    }

    #[test]
    fn colon_parent_valid_gitdir_keeps_hasconfig_and_trusted_shim_errors() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let colon_parent = temp.path().join("dir:colon");
        fs::create_dir_all(&colon_parent).expect("create colon parent");
        let checkout_dir = temp.path().join("checkout");
        let meta_dir = colon_parent.join("meta.git");
        fs::create_dir_all(&checkout_dir).expect("create checkout dir");
        git_run(
            &runner,
            &checkout_dir,
            [
                "init",
                "-b",
                "main",
                "--separate-git-dir",
                &meta_dir.to_string_lossy(),
            ],
        );
        let canonical_checkout = fs::canonicalize(&checkout_dir).expect("canonical checkout");
        let c1 = commit_file(&runner, &checkout_dir, "a.txt", "1\n", "c1");
        let linked_dir = temp.path().join("linked");
        add_detached_worktree(&runner, &checkout_dir, &linked_dir, &c1);

        git_run(
            &runner,
            &checkout_dir,
            ["config", "extensions.worktreeConfig", "true"],
        );
        git_run(
            &runner,
            &checkout_dir,
            [
                "config",
                "remote.origin.url",
                "https://example.com/team/repo.git",
            ],
        );

        let primary_cfg = temp.path().join("primary.cfg");
        fs::write(
            &primary_cfg,
            format!("[core]\n\tworktree = {}\n", canonical_checkout.display()),
        )
        .expect("write primary cfg");
        fs::write(
            meta_dir.join("config.worktree"),
            format!(
                "[includeIf \"hasconfig:remote.*.url:https://example.com/**\"]\n\tpath = {}\n",
                primary_cfg.display()
            ),
        )
        .expect("write hasconfig worktree include");

        let snapshot = read_graph_snapshot(&runner, &linked_dir, None)
            .expect("valid colon gitdir must preserve Stage 1 hasconfig includes");
        assert_eq!(
            snapshot.worktrees[0].path,
            Some(canonical_checkout.to_string_lossy().into_owned())
        );

        let primary_broken = temp.path().join("primary-broken.cfg");
        fs::write(&primary_broken, "[broken section\n").expect("write primary broken cfg");
        fs::write(
            meta_dir.join("config.worktree"),
            format!("[include]\n\tpath = {}\n", primary_broken.display()),
        )
        .expect("write broken primary config.worktree");

        let alt_cfg = temp.path().join("alt.cfg");
        fs::write(&alt_cfg, "").expect("write empty GIT_CONFIG");
        let shim_runner = runner_with_git_env_wrapper(
            temp.path(),
            &runner,
            "git-colon-valid-shim",
            &[("GIT_CONFIG", &alt_cfg)],
        );
        let err = read_graph_snapshot(&shim_runner, &linked_dir, None)
            .expect_err("valid colon gitdir must still surface trusted primary errors under shim");
        assert!(
            err.output.contains("primary-broken.cfg"),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn paging_with_stash_namespace_collision_and_working_tree_path_conflict() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("stash-collision");
        init_empty_repo(&runner, &repo_dir);

        let c1 = commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");
        let c2 = commit_file(&runner, &repo_dir, "a.txt", "2\n", "c2");
        git_run(&runner, &repo_dir, ["update-ref", "refs/stash/other", &c1]);
        git_run(&runner, &repo_dir, ["update-ref", "refs/refs/stash", &c1]);

        // No `refs/stash` exists yet; `refs/stash/other` and `refs/refs/stash` must not trigger stash log.
        let page = read_history_page_for_repo(&runner, &repo_dir, 1, Some(1))
            .expect("page without refs/stash");
        assert_eq!(page.commits.len(), 1);
        assert_eq!(page.commits[0].hash, c1);

        // Now remove `refs/stash/other` and `refs/refs/stash`, create a real stash, and add a
        // working-tree file at `refs/stash` to confirm `--` disambiguates rev vs path.
        git_run(&runner, &repo_dir, ["update-ref", "-d", "refs/stash/other"]);
        git_run(&runner, &repo_dir, ["update-ref", "-d", "refs/refs/stash"]);
        fs::write(repo_dir.join("a.txt"), "dirty\n").expect("dirty file");
        git_run(
            &runner,
            &repo_dir,
            [
                "-c",
                "user.name=Canopy Author",
                "-c",
                "user.email=author@example.com",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "commit.gpgsign=false",
                "stash",
                "push",
                "-m",
                "real stash",
            ],
        );
        fs::create_dir_all(repo_dir.join("refs")).expect("create refs dir");
        fs::write(repo_dir.join("refs").join("stash"), "working tree file\n")
            .expect("write working tree refs/stash file");

        let snapshot = read_graph_snapshot(&runner, &repo_dir, Some(1))
            .expect("snapshot with working-tree refs/stash path");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert_eq!(snapshot.history.commits[0].hash, c2);
    }

    #[test]
    fn graph_reads_succeed_while_index_lock_is_held() {
        let runner = real_git_runner();
        let temp = TempDir::new().expect("temp dir");
        let repo_dir = temp.path().join("locked");
        init_empty_repo(&runner, &repo_dir);
        commit_file(&runner, &repo_dir, "a.txt", "1\n", "c1");

        let lock_path = repo_dir.join(".git").join("index.lock");
        fs::write(&lock_path, "locked by another git process\n").expect("write lock");

        let snapshot = read_graph_snapshot(&runner, &repo_dir, None)
            .expect("read graph succeeds with index.lock held");
        assert_eq!(snapshot.history.commits.len(), 1);
        assert!(lock_path.exists(), "Canopy must never remove index.lock");
    }

    #[test]
    fn serializes_graph_snapshot_matching_typescript_contract() {
        let snapshot = GraphSnapshot {
            refs: RepositoryRefs {
                head: HeadState::Branch {
                    name: "main".to_owned(),
                    ref_name: "refs/heads/main".to_owned(),
                    commit: "1111111111111111111111111111111111111111".to_owned(),
                    is_lossy_name: false,
                },
                local_branches: vec![LocalBranchRef {
                    name: "main".to_owned(),
                    ref_name: "refs/heads/main".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    upstream: Some(BranchUpstream {
                        ref_name: "refs/remotes/origin/main".to_owned(),
                        short_name: "origin/main".to_owned(),
                        remote_name: Some("origin".to_owned()),
                        remote_ref: Some("refs/heads/main".to_owned()),
                    }),
                    is_lossy_name: false,
                }],
                remote_branches: vec![RemoteBranchRef {
                    name: "origin/main".to_owned(),
                    ref_name: "refs/remotes/origin/main".to_owned(),
                    remote: "origin".to_owned(),
                    branch: "main".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    is_default: true,
                    is_lossy_name: false,
                }],
                tags: vec![TagRef {
                    name: "v1".to_owned(),
                    ref_name: "refs/tags/v1".to_owned(),
                    target: "1111111111111111111111111111111111111111".to_owned(),
                    is_annotated: false,
                }],
            },
            worktrees: vec![WorktreeInfo {
                path: Some("/tmp/repo".to_owned()),
                name: "repo".to_owned(),
                head: Some("1111111111111111111111111111111111111111".to_owned()),
                branch: Some("main".to_owned()),
                branch_ref: Some("refs/heads/main".to_owned()),
                is_detached: false,
                is_bare: false,
                is_locked: false,
                lock_reason: None,
                is_missing: false,
                missing_reason: None,
                is_current: true,
            }],
            stashes: vec![StashEntry {
                hash: "2222222222222222222222222222222222222222".to_owned(),
                base_commit: "1111111111111111111111111111111111111111".to_owned(),
                message: "WIP on main: init".to_owned(),
                timestamp: 1_733_600_100,
                selector: Some("refs/stash@{0}".to_owned()),
            }],
            history: HistoryPage {
                commits: vec![GraphCommit {
                    hash: "1111111111111111111111111111111111111111".to_owned(),
                    parents: Vec::new(),
                    author_name: "Ada".to_owned(),
                    author_email: "ada@example.com".to_owned(),
                    author_timestamp: 1_733_600_000,
                    subject: "init".to_owned(),
                }],
                offset: 0,
                page_size: DEFAULT_HISTORY_PAGE_SIZE,
                has_more: false,
                next_offset: None,
            },
        };

        let json = serde_json::to_value(&snapshot).expect("serialize snapshot");
        assert_eq!(json["refs"]["head"]["kind"], "branch");
        assert_eq!(json["refs"]["head"]["refName"], "refs/heads/main");
        assert_eq!(json["refs"]["remoteBranches"][0]["isDefault"], true);
        assert_eq!(json["worktrees"][0]["isCurrent"], true);
        assert_eq!(
            json["stashes"][0]["baseCommit"],
            "1111111111111111111111111111111111111111"
        );
        assert_eq!(json["history"]["pageSize"], DEFAULT_HISTORY_PAGE_SIZE);
        assert_eq!(
            json["history"]["commits"][0]["authorTimestamp"],
            1_733_600_000
        );
    }

    #[test]
    #[ignore = "local benchmark against an external repository set in CANOPY_BENCH_REPO"]
    fn measure_first_page_on_env_repo() {
        let Ok(repo_env) = std::env::var("CANOPY_BENCH_REPO") else {
            return;
        };
        let repo_path = PathBuf::from(repo_env);
        let runner = real_git_runner();
        let mut durations_ms = Vec::new();
        let mut last_snapshot = None;
        for _ in 0..5 {
            let started = std::time::Instant::now();
            let snapshot = read_graph_snapshot(&runner, &repo_path, None)
                .expect("benchmark read_graph_snapshot");
            durations_ms.push(started.elapsed().as_secs_f64() * 1000.0);
            last_snapshot = Some(snapshot);
        }
        durations_ms.sort_by(f64::total_cmp);
        let snap = last_snapshot.expect("at least one run");
        println!(
            "repo={} commits={} has_more={} local_branches={} remote_branches={} tags={} worktrees={} min_ms={:.2} median_ms={:.2} max_ms={:.2}",
            repo_path.display(),
            snap.history.commits.len(),
            snap.history.has_more,
            snap.refs.local_branches.len(),
            snap.refs.remote_branches.len(),
            snap.refs.tags.len(),
            snap.worktrees.len(),
            durations_ms[0],
            durations_ms[durations_ms.len() / 2],
            durations_ms[durations_ms.len() - 1],
        );
    }
}
