use std::fmt::Write;

use ts_rs::TS;

use crate::commands::worktrees::{OpenWorktreeResult, WorktreeDestination};
use crate::git::branches::{
    BranchNameValidation, CreateBranchResult, DeleteLocalBranchResult,
    DeleteWorktreeAndBranchResult, LocalBranchDeletePlan, WorktreeDeleteOffer,
};
use crate::git::checkout::{CheckoutBranchResult, CheckoutTarget, StashAndSwitchResult};
use crate::git::commit::{AmendContext, AmendUnavailableReason, CommitResult};
use crate::git::commit_detail::{ChangedFile, CommitDetail, FileChangeStatus};
use crate::git::conflicts::{
    ConflictFile, ConflictFileContent, ConflictLineEnding, ConflictResolution, ConflictSegment,
    ConflictSegmentKind, ConflictSideLabels, ConflictWholeFileReason, ResolveConflictResult,
};
use crate::git::diff::{DiffHunk, DiffLine, DiffLineKind, FileDiff};
use crate::git::discard::{DiscardEntryKind, DiscardTarget, DiscardUnstagedResult};
use crate::git::error::{CommandError, DivergentPullInfo, FailureClass, PushRejectedInfo};
use crate::git::fetch::FetchResult;
use crate::git::graph::GraphSnapshot;
use crate::git::history::{DEFAULT_HISTORY_PAGE_SIZE, GraphCommit, HistoryPage};
use crate::git::history_changes::RebasePlan;
use crate::git::interactive_rebase::{
    InteractiveRebaseAction, InteractiveRebaseCommit, InteractiveRebaseEntry, InteractiveRebasePlan,
};
use crate::git::operations::{OperationActionOutcome, OperationActionResult};
use crate::git::patch::DiffLineRef;
use crate::git::pull::{
    PullExplicitTarget, PullResult, PullStrategy, PullTarget, RepositoryPullTarget,
};
use crate::git::push::{PushMode, PushRemoteOption, PushResult, PushTarget, RepositoryPushTarget};
use crate::git::refs::{
    BranchUpstream, HeadState, LocalBranchRef, RemoteBranchRef, RepositoryRefs, TagRef,
};
use crate::git::remote_branches::{DeleteRemoteBranchResult, RemoteBranchDeletePlan};
use crate::git::staging::WorkingCopyFileDiff;
use crate::git::stash_apply::StashApplyState;
use crate::git::stashes::{ApplyStashResult, CreateStashResult, DropStashResult, StashEntry};
use crate::git::status::{
    RepositoryOperation, WorkingCopyChangeType, WorkingCopyEntry, WorkingCopySide,
    WorkingCopyStatus,
};
use crate::git::worktrees::WorktreeInfo;
use crate::github::{
    BranchPullRequestBadge, PullRequestLookupResult, PullRequestState, PullRequestSummary,
    PullRequestUnavailableReason,
};
use crate::menu::{MENU_CLOSE_TAB_EVENT, MENU_OPEN_REPOSITORY_EVENT};
use crate::paradev::ParadevWorkspace;
use crate::repositories::events::{
    AUTO_FETCH_STATUS_EVENT, AutoFetchState, AutoFetchStatusEvent, OPERATION_FINISHED_EVENT,
    OPERATION_STARTED_EVENT, OperationFinishedEvent, OperationStartedEvent,
    REPOSITORY_CHANGED_EVENT, REPOSITORY_CLOSED_EVENT, RepositoryChangedEvent,
    RepositoryClosedEvent, SYNC_TRIGGERED_EVENT, SyncTrigger, SyncTriggeredEvent,
};
use crate::repositories::registry::{RepositoryId, RepositorySession};
use crate::repositories::tabs::{SelectionSessionId, TabEntry, TabId, TabsSnapshot};
use crate::shell_env::{ExecutablesInfo, PathSource};

fn append_event_constants(output: &mut String) {
    let _ = writeln!(output, "export const REPOSITORY_EVENTS = {{");
    let _ = writeln!(
        output,
        "\trepositoryChanged: \"{REPOSITORY_CHANGED_EVENT}\","
    );
    let _ = writeln!(output, "\trepositoryClosed: \"{REPOSITORY_CLOSED_EVENT}\",");
    let _ = writeln!(output, "\toperationStarted: \"{OPERATION_STARTED_EVENT}\",");
    let _ = writeln!(
        output,
        "\toperationFinished: \"{OPERATION_FINISHED_EVENT}\","
    );
    let _ = writeln!(output, "\tautoFetchStatus: \"{AUTO_FETCH_STATUS_EVENT}\",");
    let _ = writeln!(output, "\tsyncTriggered: \"{SYNC_TRIGGERED_EVENT}\",");
    let _ = writeln!(output, "}} as const;\n");

    let _ = writeln!(output, "export const MENU_EVENTS = {{");
    let _ = writeln!(
        output,
        "\topenRepository: \"{MENU_OPEN_REPOSITORY_EVENT}\","
    );
    let _ = writeln!(output, "\tcloseTab: \"{MENU_CLOSE_TAB_EVENT}\",");
    let _ = writeln!(output, "}} as const;\n");

    let _ = writeln!(
        output,
        "export const DEFAULT_HISTORY_PAGE_SIZE = {DEFAULT_HISTORY_PAGE_SIZE};\n"
    );
}

fn sync_and_pr_declarations(cfg: &ts_rs::Config) -> [String; 21] {
    [
        FetchResult::decl(cfg),
        PullStrategy::decl(cfg),
        PullExplicitTarget::decl(cfg),
        PullTarget::decl(cfg),
        RepositoryPullTarget::decl(cfg),
        PullResult::decl(cfg),
        PushRemoteOption::decl(cfg),
        PushTarget::decl(cfg),
        RepositoryPushTarget::decl(cfg),
        PushMode::decl(cfg),
        PushResult::decl(cfg),
        AutoFetchState::decl(cfg),
        AutoFetchStatusEvent::decl(cfg),
        SyncTrigger::decl(cfg),
        SyncTriggeredEvent::decl(cfg),
        RepositoryClosedEvent::decl(cfg),
        PullRequestState::decl(cfg),
        PullRequestSummary::decl(cfg),
        BranchPullRequestBadge::decl(cfg),
        PullRequestUnavailableReason::decl(cfg),
        PullRequestLookupResult::decl(cfg),
    ]
}

/// Renders the TypeScript IPC contract (`src/ipc/bindings.ts`) deterministically
/// from Rust payload types and event channel constants.
#[must_use]
pub fn render_typescript_bindings() -> String {
    let mut output = String::from(
        "// This file is generated by `moon run canopy:bindings`.\n// Do not edit it manually.\n\n",
    );
    append_event_constants(&mut output);

    let cfg = ts_rs::Config::default();
    let declarations = [
        PathSource::decl(&cfg),
        ExecutablesInfo::decl(&cfg),
        DivergentPullInfo::decl(&cfg),
        PushRejectedInfo::decl(&cfg),
        FailureClass::decl(&cfg),
        CommandError::decl(&cfg),
        RepositoryId::decl(&cfg),
        RepositorySession::decl(&cfg),
        SelectionSessionId::decl(&cfg),
        TabId::decl(&cfg),
        TabEntry::decl(&cfg),
        TabsSnapshot::decl(&cfg),
        RepositoryChangedEvent::decl(&cfg),
        OperationStartedEvent::decl(&cfg),
        OperationFinishedEvent::decl(&cfg),
        GraphCommit::decl(&cfg),
        HistoryPage::decl(&cfg),
        BranchUpstream::decl(&cfg),
        LocalBranchRef::decl(&cfg),
        RemoteBranchRef::decl(&cfg),
        TagRef::decl(&cfg),
        HeadState::decl(&cfg),
        RepositoryRefs::decl(&cfg),
        WorktreeInfo::decl(&cfg),
        StashEntry::decl(&cfg),
        CreateStashResult::decl(&cfg),
        ApplyStashResult::decl(&cfg),
        DropStashResult::decl(&cfg),
        GraphSnapshot::decl(&cfg),
        FileChangeStatus::decl(&cfg),
        ChangedFile::decl(&cfg),
        CommitDetail::decl(&cfg),
        DiffLineKind::decl(&cfg),
        DiffLine::decl(&cfg),
        DiffHunk::decl(&cfg),
        FileDiff::decl(&cfg),
        DiffLineRef::decl(&cfg),
        WorkingCopySide::decl(&cfg),
        WorkingCopyChangeType::decl(&cfg),
        WorkingCopyEntry::decl(&cfg),
        WorkingCopyFileDiff::decl(&cfg),
        RepositoryOperation::decl(&cfg),
        StashApplyState::decl(&cfg),
        WorkingCopyStatus::decl(&cfg),
        OperationActionOutcome::decl(&cfg),
        OperationActionResult::decl(&cfg),
        RebasePlan::decl(&cfg),
        InteractiveRebaseAction::decl(&cfg),
        InteractiveRebaseCommit::decl(&cfg),
        InteractiveRebasePlan::decl(&cfg),
        InteractiveRebaseEntry::decl(&cfg),
        DiscardEntryKind::decl(&cfg),
        DiscardTarget::decl(&cfg),
        DiscardUnstagedResult::decl(&cfg),
        ParadevWorkspace::decl(&cfg),
        WorktreeDestination::decl(&cfg),
        OpenWorktreeResult::decl(&cfg),
        BranchNameValidation::decl(&cfg),
        CreateBranchResult::decl(&cfg),
        WorktreeDeleteOffer::decl(&cfg),
        LocalBranchDeletePlan::decl(&cfg),
        DeleteLocalBranchResult::decl(&cfg),
        DeleteWorktreeAndBranchResult::decl(&cfg),
        RemoteBranchDeletePlan::decl(&cfg),
        DeleteRemoteBranchResult::decl(&cfg),
        CheckoutTarget::decl(&cfg),
        CheckoutBranchResult::decl(&cfg),
        StashAndSwitchResult::decl(&cfg),
        AmendUnavailableReason::decl(&cfg),
        AmendContext::decl(&cfg),
        CommitResult::decl(&cfg),
        ConflictSideLabels::decl(&cfg),
        ConflictSegmentKind::decl(&cfg),
        ConflictSegment::decl(&cfg),
        ConflictLineEnding::decl(&cfg),
        ConflictWholeFileReason::decl(&cfg),
        ConflictFileContent::decl(&cfg),
        ConflictFile::decl(&cfg),
        ConflictResolution::decl(&cfg),
        ResolveConflictResult::decl(&cfg),
    ];

    for declaration in declarations
        .into_iter()
        .chain(sync_and_pr_declarations(&cfg))
    {
        let _ = writeln!(output, "export {declaration}\n");
    }

    output
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPECTED_CONTRACT_SYMBOLS: &[&str] = &[
        "export const REPOSITORY_EVENTS =",
        "export const MENU_EVENTS =",
        "canopy://repository-changed",
        "canopy://repository-closed",
        "canopy://operation-started",
        "canopy://operation-finished",
        "canopy://auto-fetch-status",
        "canopy://sync-triggered",
        "canopy://menu-open-repository",
        "canopy://menu-close-tab",
        "export type PathSource =",
        "export type ExecutablesInfo =",
        "export type DivergentPullInfo =",
        "export type PushRejectedInfo =",
        "export type FailureClass =",
        "export type CommandError =",
        "export type RepositoryId =",
        "export type RepositorySession =",
        "export type SelectionSessionId =",
        "export type TabId =",
        "export type TabEntry =",
        "export type TabsSnapshot =",
        "export type RepositoryChangedEvent =",
        "export type OperationStartedEvent =",
        "export type OperationFinishedEvent =",
        "export const DEFAULT_HISTORY_PAGE_SIZE = 5000;",
        "export type GraphCommit =",
        "export type HistoryPage =",
        "export type BranchUpstream =",
        "export type LocalBranchRef =",
        "export type RemoteBranchRef =",
        "export type TagRef =",
        "export type HeadState =",
        "export type RepositoryRefs =",
        "export type WorktreeInfo =",
        "export type StashEntry =",
        "export type CreateStashResult =",
        "export type ApplyStashResult =",
        "export type DropStashResult =",
        "export type GraphSnapshot =",
        "export type FileChangeStatus =",
        "export type ChangedFile =",
        "export type CommitDetail =",
        "export type DiffLineKind =",
        "export type DiffLine =",
        "export type DiffHunk =",
        "export type FileDiff =",
        "export type DiffLineRef =",
        "export type WorkingCopySide =",
        "export type WorkingCopyChangeType =",
        "export type WorkingCopyEntry =",
        "export type WorkingCopyFileDiff =",
        "export type RepositoryOperation =",
        "export type StashApplyState =",
        "export type WorkingCopyStatus =",
        "export type OperationActionOutcome =",
        "export type OperationActionResult =",
        "export type RebasePlan =",
        "export type InteractiveRebaseAction =",
        "export type InteractiveRebaseCommit =",
        "export type InteractiveRebasePlan =",
        "export type InteractiveRebaseEntry =",
        "export type DiscardEntryKind =",
        "export type DiscardTarget =",
        "export type DiscardUnstagedResult =",
        "export type ParadevWorkspace =",
        "export type WorktreeDestination =",
        "export type OpenWorktreeResult =",
        "export type BranchNameValidation =",
        "export type CreateBranchResult =",
        "export type WorktreeDeleteOffer =",
        "export type LocalBranchDeletePlan =",
        "export type DeleteLocalBranchResult =",
        "export type DeleteWorktreeAndBranchResult =",
        "export type RemoteBranchDeletePlan =",
        "export type DeleteRemoteBranchResult =",
        "export type CheckoutTarget =",
        "export type CheckoutBranchResult =",
        "export type StashAndSwitchResult =",
        "export type AmendUnavailableReason =",
        "export type AmendContext =",
        "export type CommitResult =",
        "export type ConflictSideLabels =",
        "export type ConflictSegmentKind =",
        "export type ConflictSegment =",
        "export type ConflictLineEnding =",
        "export type ConflictWholeFileReason =",
        "export type ConflictFileContent =",
        "export type ConflictFile =",
        "export type ConflictResolution =",
        "export type ResolveConflictResult =",
        "export type FetchResult =",
        "export type PullStrategy =",
        "export type PullExplicitTarget =",
        "export type PullTarget =",
        "export type RepositoryPullTarget =",
        "export type PullResult =",
        "export type PushRemoteOption =",
        "export type PushTarget =",
        "export type RepositoryPushTarget =",
        "export type PushMode =",
        "export type PushResult =",
        "export type AutoFetchState =",
        "export type AutoFetchStatusEvent =",
        "export type SyncTrigger =",
        "export type SyncTriggeredEvent =",
        "export type RepositoryClosedEvent =",
        "export type PullRequestState =",
        "export type PullRequestSummary =",
        "export type BranchPullRequestBadge =",
        "export type PullRequestUnavailableReason =",
        "export type PullRequestLookupResult =",
    ];

    #[test]
    fn renders_deterministic_typescript_bindings_with_all_contract_symbols() {
        let first = render_typescript_bindings();
        let second = render_typescript_bindings();
        assert_eq!(first, second);

        for expected in EXPECTED_CONTRACT_SYMBOLS {
            assert!(first.contains(expected), "missing `{expected}` in bindings");
        }
    }
}
