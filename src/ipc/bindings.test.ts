import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_PAGE_SIZE, REPOSITORY_EVENTS } from "./bindings";
import type {
	AmendContext,
	AmendUnavailableReason,
	ApplyStashResult,
	AutoFetchState,
	AutoFetchStatusEvent,
	BranchNameValidation,
	BranchPullRequestBadge,
	CheckoutBranchResult,
	CheckoutTarget,
	CommandError,
	CommitDetail,
	CommitResult,
	ConflictFile,
	ConflictFileContent,
	ConflictLineEnding,
	ConflictResolution,
	ConflictSegmentKind,
	CreateBranchResult,
	CreateStashResult,
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
	DiffLineKind,
	DiffLineRef,
	DiscardEntryKind,
	DiscardTarget,
	DiscardUnstagedResult,
	DropStashResult,
	FailureClass,
	FetchResult,
	FileChangeStatus,
	FileDiff,
	GraphSnapshot,
	HeadState,
	HistoryPage,
	LocalBranchDeletePlan,
	OpenWorktreeResult,
	OperationActionOutcome,
	OperationActionResult,
	PullRequestLookupResult,
	PullRequestState,
	PullRequestSummary,
	PullRequestUnavailableReason,
	PullResult,
	PullStrategy,
	PullTarget,
	PushMode,
	PushResult,
	PushTarget,
	RemoteBranchDeletePlan,
	RepositoryClosedEvent,
	RepositoryOperation,
	RepositoryPullTarget,
	RepositoryPushTarget,
	RepositorySession,
	ResolveConflictResult,
	StashAndSwitchResult,
	StashEntry,
	SyncTrigger,
	SyncTriggeredEvent,
	WorkingCopyChangeType,
	WorkingCopyFileDiff,
	WorkingCopySide,
	WorkingCopyStatus,
} from "./bindings";

function assertNever(value: never): never {
	throw new Error(`Unexpected failure class: ${JSON.stringify(value)}`);
}

function formatFailureClass(failure: FailureClass): string {
	switch (failure.kind) {
		case "IndexLocked": {
			return `locked:${failure.lockPath}`;
		}
		case "CheckoutBlockedByLocalChanges": {
			return "checkoutBlocked";
		}
		case "DivergentPullWithoutStrategy": {
			return `divergent:${failure.branch}:${failure.upstream}:${failure.ahead}:${failure.behind}`;
		}
		case "PushRejected": {
			return `pushRejected:${failure.branch}:${failure.remote}:${failure.ahead}:${failure.behind}`;
		}
		case "Other": {
			return "other";
		}
		default: {
			return assertNever(failure);
		}
	}
}

function formatHeadState(head: HeadState): string {
	switch (head.kind) {
		case "branch": {
			return `branch:${head.name}:${head.commit}`;
		}
		case "detached": {
			return `detached:${head.commit}`;
		}
		case "unborn": {
			return `unborn:${head.name}`;
		}
		default: {
			return assertNever(head);
		}
	}
}

function formatOpenWorktreeResult(result: OpenWorktreeResult): string {
	switch (result.kind) {
		case "openedInParadev": {
			return `paradev:${result.workspace.id}`;
		}
		case "openedInCanopyTab": {
			return `tab:${result.snapshot.activeTabId ?? "none"}`;
		}
		case "missing": {
			return `missing:${result.name}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function isCommandError(value: unknown): value is CommandError {
	return (
		typeof value === "object" &&
		value !== null &&
		"message" in value &&
		"failureClass" in value
	);
}

function isRepositorySession(value: unknown): value is RepositorySession {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		"name" in value
	);
}

function isHistoryPage(value: unknown): value is HistoryPage {
	return (
		typeof value === "object" &&
		value !== null &&
		"commits" in value &&
		"hasMore" in value
	);
}

function isGraphSnapshot(value: unknown): value is GraphSnapshot {
	return (
		typeof value === "object" &&
		value !== null &&
		"refs" in value &&
		"worktrees" in value &&
		"stashes" in value &&
		"history" in value
	);
}

function formatPullRequestLookupResult(
	result: PullRequestLookupResult,
): string {
	switch (result.status) {
		case "noGitHubRemote": {
			return "noRemote";
		}
		case "unavailable": {
			return `unavailable:${result.reason}:${result.fixCommand}`;
		}
		case "ready": {
			return `ready:${result.remoteName}:${result.owner}/${result.repo}:${Object.keys(result.badgesByRef).length}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatCreateStashResult(result: CreateStashResult): string {
	switch (result.kind) {
		case "created": {
			return `created:${result.stash.hash}`;
		}
		case "nothingToStash": {
			return "nothing";
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatApplyStashResult(result: ApplyStashResult): string {
	switch (result.kind) {
		case "applied": {
			return `applied:${result.hash}:${result.dropped}`;
		}
		case "refusedDirtyWorkingCopy": {
			return `dirty:${result.changedFileCount}`;
		}
		case "notFound": {
			return `missing:${result.hash}`;
		}
		case "conflicted": {
			return `conflicted:${result.hash}:${result.conflictCount}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatDropStashResult(result: DropStashResult): string {
	switch (result.kind) {
		case "dropped": {
			return `dropped:${result.hash}`;
		}
		case "notFound": {
			return `missing:${result.hash}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatFileChangeStatus(status: FileChangeStatus): string {
	switch (status) {
		case "added": {
			return "A";
		}
		case "modified": {
			return "M";
		}
		case "deleted": {
			return "D";
		}
		case "renamed": {
			return "R";
		}
		default: {
			return assertNever(status);
		}
	}
}

function formatDiffLineKind(kind: DiffLineKind): string {
	switch (kind) {
		case "context": {
			return " ";
		}
		case "addition": {
			return "+";
		}
		case "deletion": {
			return "-";
		}
		case "noNewline": {
			return "\\";
		}
		default: {
			return assertNever(kind);
		}
	}
}

function formatBranchNameValidation(result: BranchNameValidation): string {
	switch (result.kind) {
		case "valid": {
			return `valid:${result.branch}`;
		}
		case "invalidName": {
			return `invalid:${result.branch}:${result.reason}`;
		}
		case "alreadyExists": {
			return `exists:${result.branch}:${result.reason}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatCreateBranchResult(result: CreateBranchResult): string {
	switch (result.kind) {
		case "created": {
			return `created:${result.branch}:${result.commit}`;
		}
		case "invalidName": {
			return `invalid:${result.branch}`;
		}
		case "alreadyExists": {
			return `exists:${result.branch}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatDeletePlan(plan: LocalBranchDeletePlan): string {
	switch (plan.kind) {
		case "confirm": {
			return `confirm:${plan.branch}:${plan.tipHash}:${plan.unreachableCommitCount}`;
		}
		case "refusedCurrentBranch": {
			return `current:${plan.branch}`;
		}
		case "refusedCheckedOutInWorktree": {
			return `worktree:${plan.branch}:${plan.worktreeName}`;
		}
		default: {
			return assertNever(plan);
		}
	}
}

function formatCheckoutTarget(target: CheckoutTarget): string {
	switch (target.kind) {
		case "local": {
			return `local:${target.branch}`;
		}
		case "remote": {
			return `remote:${target.remote}/${target.branch}`;
		}
		default: {
			return assertNever(target);
		}
	}
}

function formatStashAndSwitchResult(result: StashAndSwitchResult): string {
	switch (result.kind) {
		case "switched": {
			return `switched:${result.branch}:${result.createdTracking ?? "none"}`;
		}
		case "switchFailedAfterStash": {
			return `failed:${result.branch}:${result.stash.hash}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatDeleteResult(result: DeleteLocalBranchResult): string {
	switch (result.kind) {
		case "deleted": {
			return `deleted:${result.branch}`;
		}
		case "confirmationChanged": {
			return `changed:${result.branch}:${result.tipHash}:${result.unreachableCommitCount}`;
		}
		case "refusedCurrentBranch": {
			return `current:${result.branch}`;
		}
		case "refusedCheckedOutInWorktree": {
			return `worktree:${result.branch}:${result.worktreeName}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function formatRemoteDeletePlan(plan: RemoteBranchDeletePlan): string {
	switch (plan.kind) {
		case "confirm": {
			return `confirm:${plan.remote}/${plan.branch}:${plan.remoteBranch}:${plan.tipHash}:${plan.unreachableCommitCount}`;
		}
		case "refusedDefaultBranch": {
			return `default:${plan.remote}/${plan.branch}`;
		}
		default: {
			return assertNever(plan);
		}
	}
}

function formatRemoteDeleteResult(result: DeleteRemoteBranchResult): string {
	switch (result.kind) {
		case "deleted": {
			return `deleted:${result.remote}/${result.branch}`;
		}
		case "confirmationChanged": {
			return `changed:${result.remote}/${result.branch}:${result.remoteBranch}:${result.tipHash}:${result.unreachableCommitCount}`;
		}
		case "refusedDefaultBranch": {
			return `default:${result.remote}/${result.branch}`;
		}
		default: {
			return assertNever(result);
		}
	}
}

function isCommitDetail(value: unknown): value is CommitDetail {
	return (
		typeof value === "object" &&
		value !== null &&
		"hash" in value &&
		"files" in value
	);
}

function isFileDiff(value: unknown): value is FileDiff {
	return (
		typeof value === "object" &&
		value !== null &&
		"path" in value &&
		"hunks" in value
	);
}

function isDiffLineRef(value: unknown): value is DiffLineRef {
	return (
		typeof value === "object" &&
		value !== null &&
		"hunkIndex" in value &&
		"lineIndex" in value
	);
}

function isWorkingCopyFileDiff(value: unknown): value is WorkingCopyFileDiff {
	return (
		typeof value === "object" &&
		value !== null &&
		"side" in value &&
		"diff" in value &&
		"canStageLines" in value &&
		"diffFingerprint" in value
	);
}

function formatWorkingCopySide(side: WorkingCopySide): string {
	switch (side) {
		case "staged": {
			return "S";
		}
		case "unstaged": {
			return "U";
		}
		default: {
			return assertNever(side);
		}
	}
}

function formatWorkingCopyChangeType(
	changeType: WorkingCopyChangeType,
): string {
	switch (changeType) {
		case "added": {
			return "A";
		}
		case "modified": {
			return "M";
		}
		case "deleted": {
			return "D";
		}
		case "renamed": {
			return "R";
		}
		case "copied": {
			return "C";
		}
		case "typeChanged": {
			return "T";
		}
		case "untracked": {
			return "?";
		}
		case "conflicted": {
			return "!";
		}
		default: {
			return assertNever(changeType);
		}
	}
}

function formatRepositoryOperation(op: RepositoryOperation): string {
	switch (op) {
		case "none": {
			return "none";
		}
		case "merge": {
			return "merge";
		}
		case "rebase": {
			return "rebase";
		}
		case "cherryPick": {
			return "cherryPick";
		}
		default: {
			return assertNever(op);
		}
	}
}

function formatDiscardEntryKind(kind: DiscardEntryKind): string {
	switch (kind) {
		case "tracked": {
			return "tracked";
		}
		case "untracked": {
			return "untracked";
		}
		default: {
			return assertNever(kind);
		}
	}
}

function formatConflictSegmentKind(kind: ConflictSegmentKind): string {
	switch (kind) {
		case "unchanged":
		case "autoMergedCurrent":
		case "autoMergedIncoming":
		case "autoMergedBoth":
		case "conflict": {
			return kind;
		}
		default: {
			return assertNever(kind);
		}
	}
}

function formatConflictLineEnding(ending: ConflictLineEnding): string {
	switch (ending) {
		case "lf":
		case "crlf": {
			return ending;
		}
		default: {
			return assertNever(ending);
		}
	}
}

function formatConflictContent(content: ConflictFileContent): string {
	switch (content.kind) {
		case "text": {
			return `text:${content.conflictCount}:${formatConflictLineEnding(content.lineEnding)}`;
		}
		case "wholeFile": {
			return `wholeFile:${content.reason}:${String(content.currentSize)}:${String(content.incomingSize)}`;
		}
		case "deletedOnOneSide": {
			return `deleted:${String(content.currentPresent)}:${String(content.incomingPresent)}`;
		}
		default: {
			return assertNever(content);
		}
	}
}

function formatConflictResolution(res: ConflictResolution): string {
	switch (res.kind) {
		case "text": {
			return `text:${res.content}`;
		}
		case "keepCurrent":
		case "keepIncoming":
		case "deleteFile": {
			return res.kind;
		}
		default: {
			return assertNever(res);
		}
	}
}

function isWorkingCopyStatus(value: unknown): value is WorkingCopyStatus {
	return (
		typeof value === "object" &&
		value !== null &&
		"entries" in value &&
		"changedFileCount" in value &&
		"operation" in value &&
		"canSkipOperation" in value
	);
}

function formatAmendUnavailableReason(reason: AmendUnavailableReason): string {
	switch (reason) {
		case "noCommit": {
			return "noCommit";
		}
		case "mergeInProgress": {
			return "mergeInProgress";
		}
		case "rebaseInProgress": {
			return "rebaseInProgress";
		}
		case "cherryPickInProgress": {
			return "cherryPickInProgress";
		}
		default: {
			return assertNever(reason);
		}
	}
}

function formatAmendContext(context: AmendContext): string {
	switch (context.kind) {
		case "available": {
			return `available:${context.headHash}:${context.onUpstream}`;
		}
		case "unavailable": {
			return `unavailable:${formatAmendUnavailableReason(context.reason)}`;
		}
		default: {
			return assertNever(context);
		}
	}
}

function isCommitResult(value: unknown): value is CommitResult {
	return (
		typeof value === "object" &&
		value !== null &&
		"hash" in value &&
		"amended" in value
	);
}

function formatAutoFetchState(status: AutoFetchState): string {
	switch (status.state) {
		case "idle":
			return "idle";
		case "running":
			return "running";
		case "failed":
			return `failed:${status.error.message}`;
		default:
			return assertNever(status);
	}
}

describe("generated IPC bindings", () => {
	it("exposes the repository event channel constants", () => {
		expect(REPOSITORY_EVENTS).toEqual({
			repositoryChanged: "canopy://repository-changed",
			repositoryClosed: "canopy://repository-closed",
			operationStarted: "canopy://operation-started",
			operationFinished: "canopy://operation-finished",
			autoFetchStatus: "canopy://auto-fetch-status",
			syncTriggered: "canopy://sync-triggered",
		});
	});

	it("supports exhaustive matching on FailureClass and Schema.declare wrapping", () => {
		const CommandErrorSchema = Schema.declare<CommandError>(isCommandError);
		const RepositorySessionSchema =
			Schema.declare<RepositorySession>(isRepositorySession);

		const locked: CommandError = {
			message: "Another git process is running",
			output: "fatal: index.lock",
			command: "git add foo",
			exitCode: 128,
			failureClass: {
				kind: "IndexLocked",
				lockPath: "/tmp/repo/.git/index.lock",
			},
		};
		const session: RepositorySession = {
			id: "repo-1",
			name: "canopy",
		};

		const rawLocked: unknown = locked;
		const rawSession: unknown = session;

		expect(formatFailureClass(locked.failureClass)).toBe(
			"locked:/tmp/repo/.git/index.lock",
		);
		expect(Schema.decodeUnknownSync(CommandErrorSchema)(rawLocked)).toEqual(
			locked,
		);
		expect(
			Schema.decodeUnknownSync(RepositorySessionSchema)(rawSession),
		).toEqual(session);
	});

	it("exposes DEFAULT_HISTORY_PAGE_SIZE and graph snapshot types", () => {
		expect(DEFAULT_HISTORY_PAGE_SIZE).toBe(5000);

		const HistoryPageSchema = Schema.declare<HistoryPage>(isHistoryPage);
		const GraphSnapshotSchema = Schema.declare<GraphSnapshot>(isGraphSnapshot);

		const snapshot: GraphSnapshot = {
			refs: {
				head: {
					kind: "branch",
					name: "main",
					refName: "refs/heads/main",
					commit: "1111111111111111111111111111111111111111",
					isLossyName: false,
				},
				localBranches: [],
				remoteBranches: [],
				tags: [],
			},
			worktrees: [],
			stashes: [],
			history: {
				commits: [
					{
						hash: "1111111111111111111111111111111111111111",
						parents: [],
						authorName: "Ada",
						authorEmail: "ada@example.com",
						authorTimestamp: 1_733_600_000,
						subject: "init",
					},
				],
				offset: 0,
				pageSize: DEFAULT_HISTORY_PAGE_SIZE,
				hasMore: false,
				nextOffset: null,
			},
		};
		const detached: HeadState = {
			kind: "detached",
			commit: "2222222222222222222222222222222222222222",
		};
		const unborn: HeadState = {
			kind: "unborn",
			name: "main",
			refName: "refs/heads/main",
		};

		expect(formatHeadState(snapshot.refs.head)).toBe(
			"branch:main:1111111111111111111111111111111111111111",
		);
		expect(formatHeadState(detached)).toBe(
			"detached:2222222222222222222222222222222222222222",
		);
		expect(formatHeadState(unborn)).toBe("unborn:main");

		const rawHistory: unknown = snapshot.history;
		const rawSnapshot: unknown = snapshot;
		expect(Schema.decodeUnknownSync(HistoryPageSchema)(rawHistory)).toEqual(
			snapshot.history,
		);
		expect(Schema.decodeUnknownSync(GraphSnapshotSchema)(rawSnapshot)).toEqual(
			snapshot,
		);
	});

	it("exposes CommitDetail and FileDiff contract types", () => {
		expect(formatFileChangeStatus("added")).toBe("A");
		expect(formatFileChangeStatus("renamed")).toBe("R");
		expect(formatDiffLineKind("addition")).toBe("+");
		expect(formatDiffLineKind("noNewline")).toBe("\\");

		const CommitDetailSchema = Schema.declare<CommitDetail>(isCommitDetail);
		const FileDiffSchema = Schema.declare<FileDiff>(isFileDiff);

		const detail: CommitDetail = {
			hash: "1111111111111111111111111111111111111111",
			parents: [],
			authorName: "Ada",
			authorEmail: "ada@example.com",
			authorTimestamp: 1_733_600_000,
			message: "init",
			files: [
				{
					path: "README.md",
					oldPath: null,
					pathBytes: Array.from(new TextEncoder().encode("README.md")),
					oldPathBytes: null,
					status: "added",
					isBinary: false,
					additions: 1,
					deletions: 0,
				},
			],
		};
		const diff: FileDiff = {
			path: "README.md",
			oldPath: null,
			status: "added",
			isBinary: false,
			additions: 1,
			deletions: 0,
			oldMode: null,
			newMode: "100644",
			isTruncated: false,
			hunks: [
				{
					header: "@@ -0,0 +1,1 @@",
					oldStart: 0,
					oldCount: 0,
					newStart: 1,
					newCount: 1,
					lines: [
						{
							kind: "addition",
							oldLine: null,
							newLine: 1,
							text: "# Canopy",
						},
					],
				},
			],
		};

		const rawDetail: unknown = detail;
		const rawDiff: unknown = diff;
		expect(Schema.decodeUnknownSync(CommitDetailSchema)(rawDetail)).toEqual(
			detail,
		);
		expect(Schema.decodeUnknownSync(FileDiffSchema)(rawDiff)).toEqual(diff);
	});

	it("supports exhaustive matching on OpenWorktreeResult", () => {
		const openedParadev: OpenWorktreeResult = {
			kind: "openedInParadev",
			workspace: {
				id: "ws-1",
				worktreePath: "/repos/wt-1",
				branch: "feat/wt-1",
				url: "paradev://v2-workspace/ws-1",
			},
		};
		const openedTab: OpenWorktreeResult = {
			kind: "openedInCanopyTab",
			snapshot: { tabs: [], activeTabId: "tab-1", revision: 1 },
		};
		const missing: OpenWorktreeResult = {
			kind: "missing",
			name: "wt-gone",
			path: "/repos/wt-gone",
			reason: "missing dir",
		};

		expect(formatOpenWorktreeResult(openedParadev)).toBe("paradev:ws-1");
		expect(formatOpenWorktreeResult(openedTab)).toBe("tab:tab-1");
		expect(formatOpenWorktreeResult(missing)).toBe("missing:wt-gone");
	});

	it("supports exhaustive matching on branch IPC contract types", () => {
		const valid: BranchNameValidation = { kind: "valid", branch: "feat/a" };
		const invalid: BranchNameValidation = {
			kind: "invalidName",
			branch: "bad name",
			reason: "not valid",
		};
		const exists: BranchNameValidation = {
			kind: "alreadyExists",
			branch: "main",
			reason: "exists",
		};
		const created: CreateBranchResult = {
			kind: "created",
			branch: "feat/a",
			commit: "1111111111111111111111111111111111111111",
		};
		const confirm: LocalBranchDeletePlan = {
			kind: "confirm",
			branch: "feat/a",
			tipHash: "1111111111111111111111111111111111111111",
			unreachableCommitCount: 2,
		};
		const changed: DeleteLocalBranchResult = {
			kind: "confirmationChanged",
			branch: "feat/a",
			tipHash: "2222222222222222222222222222222222222222",
			unreachableCommitCount: 3,
		};
		const refusedCurrent: DeleteLocalBranchResult = {
			kind: "refusedCurrentBranch",
			branch: "main",
		};
		const refusedWt: DeleteLocalBranchResult = {
			kind: "refusedCheckedOutInWorktree",
			branch: "feat/wt",
			worktreeName: "wt-1",
			worktreePath: "/repos/wt-1",
			worktreeIsMissing: false,
			paradevWorkspace: null,
			worktreeDelete: null,
		};

		expect(formatBranchNameValidation(valid)).toBe("valid:feat/a");
		expect(formatBranchNameValidation(invalid)).toBe(
			"invalid:bad name:not valid",
		);
		expect(formatBranchNameValidation(exists)).toBe("exists:main:exists");
		expect(formatCreateBranchResult(created)).toBe(
			"created:feat/a:1111111111111111111111111111111111111111",
		);
		expect(formatDeletePlan(confirm)).toBe(
			"confirm:feat/a:1111111111111111111111111111111111111111:2",
		);
		expect(formatDeleteResult(changed)).toBe(
			"changed:feat/a:2222222222222222222222222222222222222222:3",
		);
		expect(formatDeleteResult(refusedCurrent)).toBe("current:main");
		expect(formatDeleteResult(refusedWt)).toBe("worktree:feat/wt:wt-1");
	});

	it("exposes WorkingCopyStatus contract types", () => {
		expect(formatWorkingCopySide("staged")).toBe("S");
		expect(formatWorkingCopySide("unstaged")).toBe("U");
		expect(formatWorkingCopyChangeType("untracked")).toBe("?");
		expect(formatWorkingCopyChangeType("conflicted")).toBe("!");
		expect(formatRepositoryOperation("cherryPick")).toBe("cherryPick");

		const WorkingCopyStatusSchema =
			Schema.declare<WorkingCopyStatus>(isWorkingCopyStatus);
		const status: WorkingCopyStatus = {
			entries: [
				{
					path: "src/app.ts",
					oldPath: null,
					pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
					oldPathBytes: null,
					changeType: "modified",
					side: "unstaged",
					conflicted: false,
				},
			],
			changedFileCount: 1,
			operation: "merge",
			operationIdentity: null,
			canSkipOperation: false,
		};
		const rawStatus: unknown = status;
		expect(
			Schema.decodeUnknownSync(WorkingCopyStatusSchema)(rawStatus),
		).toEqual(status);

		const actionOutcome: OperationActionOutcome = {
			kind: "stoppedWithoutConflicts",
			operation: "rebase",
			canSkipOperation: true,
		};
		const actionResult: OperationActionResult = {
			operation: "rebase",
			command: "git rebase --continue",
			outcome: actionOutcome,
			notice: null,
		};
		expect(actionResult.outcome.kind).toBe("stoppedWithoutConflicts");

		const DiffLineRefSchema = Schema.declare<DiffLineRef>(isDiffLineRef);
		const lineRef: DiffLineRef = { hunkIndex: 0, lineIndex: 2 };
		const rawLineRef: unknown = lineRef;
		expect(Schema.decodeUnknownSync(DiffLineRefSchema)(rawLineRef)).toEqual(
			lineRef,
		);

		const WorkingCopyFileDiffSchema = Schema.declare<WorkingCopyFileDiff>(
			isWorkingCopyFileDiff,
		);
		const wcDiff: WorkingCopyFileDiff = {
			side: "unstaged",
			diff: {
				path: "src/app.ts",
				oldPath: null,
				status: "modified",
				isBinary: false,
				additions: 1,
				deletions: 0,
				oldMode: "100644",
				newMode: "100644",
				isTruncated: false,
				hunks: [],
			},
			isUntracked: false,
			isConflicted: false,
			canStageLines: true,
			diffFingerprint: "abcd-10",
		};
		const rawWcDiff: unknown = wcDiff;
		expect(
			Schema.decodeUnknownSync(WorkingCopyFileDiffSchema)(rawWcDiff),
		).toEqual(wcDiff);
	});

	it("exposes DiscardTarget and DiscardUnstagedResult contract types", () => {
		const target: DiscardTarget = {
			pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
			kind: "tracked",
		};
		const untrackedTarget: DiscardTarget = {
			pathBytes: Array.from(new TextEncoder().encode("notes.txt")),
			kind: "untracked",
		};
		const result: DiscardUnstagedResult = {
			restoredTrackedCount: 1,
			deletedUntrackedCount: 1,
			skippedConflictedCount: 0,
		};

		expect(formatDiscardEntryKind(target.kind)).toBe("tracked");
		expect(formatDiscardEntryKind(untrackedTarget.kind)).toBe("untracked");
		expect(result.restoredTrackedCount).toBe(1);
		expect(result.deletedUntrackedCount).toBe(1);
		expect(result.skippedConflictedCount).toBe(0);
	});

	it("exposes AmendContext and CommitResult contract types", () => {
		const available: AmendContext = {
			kind: "available",
			headHash: "1111111111111111111111111111111111111111",
			summary: "feat: initial",
			description: "body",
			onUpstream: true,
			upstreamName: "origin/main",
		};
		const unavailable: AmendContext = {
			kind: "unavailable",
			reason: "mergeInProgress",
		};
		expect(formatAmendContext(available)).toBe(
			"available:1111111111111111111111111111111111111111:true",
		);
		expect(formatAmendContext(unavailable)).toBe("unavailable:mergeInProgress");

		const CommitResultSchema = Schema.declare<CommitResult>(isCommitResult);
		const result: CommitResult = {
			hash: "2222222222222222222222222222222222222222",
			amended: true,
		};
		const rawResult: unknown = result;
		expect(Schema.decodeUnknownSync(CommitResultSchema)(rawResult)).toEqual(
			result,
		);
	});

	it("supports exhaustive matching on stash IPC contract types", () => {
		const stash: StashEntry = {
			hash: "3333333333333333333333333333333333333333",
			baseCommit: "1111111111111111111111111111111111111111",
			message: "WIP on main: init",
			timestamp: 1_733_600_100,
			selector: "refs/stash@{0}",
		};
		const created: CreateStashResult = { kind: "created", stash };
		const nothing: CreateStashResult = { kind: "nothingToStash" };
		const applied: ApplyStashResult = {
			kind: "applied",
			hash: stash.hash,
			dropped: true,
		};
		const dirty: ApplyStashResult = {
			kind: "refusedDirtyWorkingCopy",
			changedFileCount: 2,
			reason: "working copy must be clean",
		};
		const applyMissing: ApplyStashResult = {
			kind: "notFound",
			hash: stash.hash,
		};
		const applyConflicted: ApplyStashResult = {
			kind: "conflicted",
			hash: stash.hash,
			message: stash.message,
			conflictCount: 2,
		};
		const dropped: DropStashResult = {
			kind: "dropped",
			hash: stash.hash,
			message: stash.message,
		};
		const dropMissing: DropStashResult = {
			kind: "notFound",
			hash: stash.hash,
		};

		expect(formatCreateStashResult(created)).toBe(`created:${stash.hash}`);
		expect(formatCreateStashResult(nothing)).toBe("nothing");
		expect(formatApplyStashResult(applied)).toBe(`applied:${stash.hash}:true`);
		expect(formatApplyStashResult(dirty)).toBe("dirty:2");
		expect(formatApplyStashResult(applyMissing)).toBe(`missing:${stash.hash}`);
		expect(formatApplyStashResult(applyConflicted)).toBe(
			`conflicted:${stash.hash}:2`,
		);
		expect(formatDropStashResult(dropped)).toBe(`dropped:${stash.hash}`);
		expect(formatDropStashResult(dropMissing)).toBe(`missing:${stash.hash}`);
	});

	it("exposes ConflictFile, ConflictResolution, and ResolveConflictResult contract types", () => {
		const file: ConflictFile = {
			path: "src/app.ts",
			pathBytes: Array.from(new TextEncoder().encode("src/app.ts")),
			version: "v1|b=-|c=100644:aaa|i=100644:bbb|wt=file:1:0:0",
			operation: "merge",
			labels: {
				currentLabel: "Current (main)",
				incomingLabel: "Incoming (topic)",
			},
			content: {
				kind: "text",
				segments: [
					{
						kind: "conflict",
						blockIndex: 0,
						currentStartLine: 1,
						currentLines: ["a"],
						currentLineEndings: ["\n"],
						incomingStartLine: 1,
						incomingLines: ["b"],
						incomingLineEndings: ["\n"],
						resultLines: [],
						resultLineEndings: [],
					},
				],
				conflictCount: 1,
				lineEnding: "lf",
			},
		};
		const resolution: ConflictResolution = { kind: "keepCurrent" };
		const result: ResolveConflictResult = {
			path: "src/app.ts",
			remainingConflictCount: 0,
		};

		expect(formatConflictSegmentKind("conflict")).toBe("conflict");
		expect(formatConflictContent(file.content)).toBe("text:1:lf");
		expect(formatConflictResolution(resolution)).toBe("keepCurrent");
		expect(result.remainingConflictCount).toBe(0);
	});

	it("supports exhaustive matching on checkout IPC contract types", () => {
		const localTarget: CheckoutTarget = { kind: "local", branch: "feat/a" };
		const remoteTarget: CheckoutTarget = {
			kind: "remote",
			remote: "origin",
			branch: "feat/b",
		};
		const checkoutResult: CheckoutBranchResult = {
			branch: "feat/b",
			createdTracking: "origin/feat/b",
			hookError: null,
		};
		const blockedFailure: FailureClass = {
			kind: "CheckoutBlockedByLocalChanges",
		};
		const stash = {
			hash: "3333333333333333333333333333333333333333",
			baseCommit: "1111111111111111111111111111111111111111",
			message: "Before switching to feat/b",
			timestamp: 1_733_600_100,
			selector: "refs/stash@{0}",
		};
		const switched: StashAndSwitchResult = {
			kind: "switched",
			branch: "feat/b",
			createdTracking: "origin/feat/b",
			stash,
			hookError: null,
		};
		const failedAfterStash: StashAndSwitchResult = {
			kind: "switchFailedAfterStash",
			branch: "feat/b",
			stash,
			error: {
				message: "fatal: already used",
				output: "fatal: already used",
				command: "git switch --no-guess feat/b",
				exitCode: 128,
				failureClass: { kind: "Other" },
			},
		};

		expect(formatFailureClass(blockedFailure)).toBe("checkoutBlocked");
		expect(formatCheckoutTarget(localTarget)).toBe("local:feat/a");
		expect(formatCheckoutTarget(remoteTarget)).toBe("remote:origin/feat/b");
		expect(checkoutResult.createdTracking).toBe("origin/feat/b");
		expect(formatStashAndSwitchResult(switched)).toBe(
			"switched:feat/b:origin/feat/b",
		);
		expect(formatStashAndSwitchResult(failedAfterStash)).toBe(
			`failed:feat/b:${stash.hash}`,
		);
	});

	it("exposes sync and auto-fetch IPC contract types", () => {
		const fetchResult: FetchResult = { command: "git fetch --all --prune" };
		const autoIdle: AutoFetchState = { state: "idle" };
		const autoRunning: AutoFetchState = { state: "running" };
		const autoFailed: AutoFetchState = {
			state: "failed",
			error: {
				message: "fatal: could not read from remote",
				output: "fatal: could not read from remote",
				command: "git fetch --all --prune",
				exitCode: 128,
				failureClass: { kind: "Other" },
			},
		};
		const statusEvent: AutoFetchStatusEvent = {
			repositoryId: "repo-1",
			status: autoFailed,
			revision: 3,
		};
		const triggers: ReadonlyArray<SyncTrigger> = [
			"tabOpen",
			"manualFetch",
			"autoFetch",
		];
		const manualTrigger: SyncTrigger = "manualFetch";
		const syncEvent: SyncTriggeredEvent = {
			repositoryId: "repo-1",
			trigger: manualTrigger,
			revision: 4,
		};
		const closedEvent: RepositoryClosedEvent = {
			repositoryId: "repo-1",
		};
		expect(REPOSITORY_EVENTS.repositoryClosed).toBe(
			"canopy://repository-closed",
		);
		expect(closedEvent.repositoryId).toBe("repo-1");

		expect(fetchResult.command).toBe("git fetch --all --prune");
		expect(triggers).toHaveLength(3);
		expect(formatAutoFetchState(autoIdle)).toBe("idle");
		expect(formatAutoFetchState(autoRunning)).toBe("running");
		expect(formatAutoFetchState(statusEvent.status)).toContain(
			"could not read",
		);
		expect(syncEvent.trigger).toBe("manualFetch");
	});

	it("exposes pull IPC contract types", () => {
		const strategies: ReadonlyArray<PullStrategy> = [
			"default",
			"rebase",
			"merge",
		];
		const target: PullTarget = {
			kind: "available",
			branch: "main",
			upstream: "origin/main",
		};
		const unavailableTarget: PullTarget = {
			kind: "unavailable",
			error: {
				message: "fatal: bad HEAD",
				output: "fatal: bad HEAD",
				command: null,
				exitCode: null,
				failureClass: { kind: "Other" },
			},
		};
		const repoTarget: RepositoryPullTarget = {
			repositoryId: "repo-1",
			target,
		};
		const pullResult: PullResult = {
			branch: "main",
			upstream: "origin/main",
			command: "git pull --rebase",
			strategy: "rebase",
			stoppedWithConflicts: false,
			operation: "none",
		};
		const divergent: FailureClass = {
			kind: "DivergentPullWithoutStrategy",
			branch: "main",
			branchIdentity: "6d61696e",
			upstream: "origin/main",
			upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
			ahead: 2,
			behind: 3,
		};

		expect(strategies).toHaveLength(3);
		expect(repoTarget.target.kind).toBe("available");
		expect(unavailableTarget.kind).toBe("unavailable");
		expect(pullResult.command).toBe("git pull --rebase");
		expect(formatFailureClass(divergent)).toBe(
			"divergent:main:origin/main:2:3",
		);
	});

	it("exposes push IPC contract types", () => {
		const upstreamTarget: PushTarget = {
			kind: "upstream",
			branch: "main",
			branchIdentity: "6d61696e",
			remote: "origin",
			upstream: "origin/main",
			upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
		};
		const targets: ReadonlyArray<PushTarget> = [
			upstreamTarget,
			{
				kind: "singleRemote",
				branch: "feat/a",
				branchIdentity: "666561742f61",
				remote: "origin",
				remoteIdentity: "6f726967696e",
			},
			{
				kind: "multipleRemotes",
				branch: "feat/b",
				branchIdentity: "666561742f62",
				remotes: [
					{ name: "origin", identity: "6f726967696e" },
					{ name: "fork", identity: "666f726b" },
				],
				defaultRemoteIdentity: "6f726967696e",
			},
			{ kind: "noRemote" },
			{ kind: "detached" },
			{ kind: "unborn", branch: "main" },
		];
		const repoTarget: RepositoryPushTarget = {
			repositoryId: "repo-1",
			target: upstreamTarget,
		};
		const mode: PushMode = {
			kind: "forceWithLease",
			expectedBranchIdentity: "6d61696e",
			expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			remoteIdentity: "6f726967696e",
			expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
			dstRefIdentity: "726566732f68656164732f6d61696e",
			expectedRemoteOid: "1111111111111111111111111111111111111111",
			setUpstream: false,
		};
		const pushResult: PushResult = {
			branch: "main",
			remote: "origin",
			upstream: "origin/main",
			command: "git push -- origin refs/heads/main:refs/heads/main",
			setUpstream: false,
			forcedWithLease: false,
		};
		const rejected: FailureClass = {
			kind: "PushRejected",
			branch: "main",
			branchIdentity: "6d61696e",
			expectedLocalOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			remote: "origin",
			remoteIdentity: "6f726967696e",
			expectedPushEndpointIdentity: "2f746d702f6f726967696e2e676974",
			upstream: "origin/main",
			upstreamIdentity: "6f726967696e:726566732f68656164732f6d61696e",
			dstRefIdentity: "726566732f68656164732f6d61696e",
			expectedRemoteOid: "1111111111111111111111111111111111111111",
			ahead: 1,
			behind: 2,
			canPull: true,
			canForceWithLease: true,
			setUpstream: false,
		};

		expect(targets).toHaveLength(6);
		expect(repoTarget.target.kind).toBe("upstream");
		expect(mode.kind).toBe("forceWithLease");
		expect(pushResult.command).toContain("git push");
		expect(formatFailureClass(rejected)).toBe("pushRejected:main:origin:1:2");
	});

	it("exposes pull request lookup IPC contract types", () => {
		const states: ReadonlyArray<PullRequestState> = [
			"open",
			"draft",
			"merged",
			"closed",
		];
		const reasons: ReadonlyArray<PullRequestUnavailableReason> = [
			"ghMissing",
			"ghLoggedOut",
			"ghFailed",
		];
		const summary: PullRequestSummary = {
			number: 42,
			state: "merged",
			headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			updatedAt: "2026-12-10T10:00:00Z",
			url: "https://github.com/g-bastianelli/canopy/pull/42",
		};
		const badge: BranchPullRequestBadge = {
			...summary,
			evaluatedTip: summary.headRefOid,
			canOfferCleanup: true,
		};
		const ready: PullRequestLookupResult = {
			status: "ready",
			avatarsByEmail: {},
			remoteName: "origin",
			owner: "g-bastianelli",
			repo: "canopy",
			byBranch: { "feat/pr": summary },
			badgesByRef: { "refs/heads/feat/pr": badge },
		};
		const unavailable: PullRequestLookupResult = {
			status: "unavailable",
			reason: "ghLoggedOut",
			message: "GitHub CLI (gh) is not logged in to github.com.",
			fixCommand: "gh auth login",
			details: null,
		};

		expect(states).toHaveLength(4);
		expect(reasons).toHaveLength(3);
		expect(formatPullRequestLookupResult({ status: "noGitHubRemote" })).toBe(
			"noRemote",
		);
		expect(formatPullRequestLookupResult(unavailable)).toBe(
			"unavailable:ghLoggedOut:gh auth login",
		);
		expect(formatPullRequestLookupResult(ready)).toBe(
			"ready:origin:g-bastianelli/canopy:1",
		);
	});

	it("exposes remote branch deletion IPC contract types", () => {
		const confirmPlan: RemoteBranchDeletePlan = {
			kind: "confirm",
			remote: "origin",
			branch: "feat/remote",
			remoteBranch: "feat/remote",
			tipHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			unreachableCommitCount: 2,
		};
		const refusedPlan: RemoteBranchDeletePlan = {
			kind: "refusedDefaultBranch",
			remote: "origin",
			branch: "main",
		};
		const deletedResult: DeleteRemoteBranchResult = {
			kind: "deleted",
			remote: "origin",
			branch: "feat/remote",
		};
		const changedResult: DeleteRemoteBranchResult = {
			kind: "confirmationChanged",
			remote: "origin",
			branch: "feat/remote",
			remoteBranch: "feat/remote",
			tipHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			unreachableCommitCount: 3,
		};
		const refusedResult: DeleteRemoteBranchResult = {
			kind: "refusedDefaultBranch",
			remote: "origin",
			branch: "main",
		};

		expect(formatRemoteDeletePlan(confirmPlan)).toBe(
			"confirm:origin/feat/remote:feat/remote:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:2",
		);
		expect(formatRemoteDeletePlan(refusedPlan)).toBe("default:origin/main");
		expect(formatRemoteDeleteResult(deletedResult)).toBe(
			"deleted:origin/feat/remote",
		);
		expect(formatRemoteDeleteResult(changedResult)).toBe(
			"changed:origin/feat/remote:feat/remote:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:3",
		);
		expect(formatRemoteDeleteResult(refusedResult)).toBe("default:origin/main");
	});
});
