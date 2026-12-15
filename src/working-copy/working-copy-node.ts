import type {
	HeadState,
	WorkingCopyChangeType,
	WorkingCopyEntry,
	WorkingCopyStatus,
} from "../ipc/bindings";

export const WORKING_COPY_ROW_ID = "working-copy";

export const EMPTY_WORKING_COPY_STATUS: WorkingCopyStatus = {
	entries: [],
	changedFileCount: 0,
	operation: "none",
	canSkipOperation: false,
	operationIdentity: null,
};

export interface WorkingCopyNodeSpec {
	readonly parentCommitHash: string | null;
	readonly changedFileCount: number;
}

function assertNeverHead(value: never): never {
	throw new Error(`Unexpected HEAD state: ${JSON.stringify(value)}`);
}

function assertNeverSide(value: never): never {
	throw new Error(`Unexpected working-copy side: ${JSON.stringify(value)}`);
}

function assertNeverChangeType(value: never): never {
	throw new Error(
		`Unexpected working-copy change type: ${JSON.stringify(value)}`,
	);
}

export function buildWorkingCopyVirtualNode(
	head: HeadState,
	status: WorkingCopyStatus,
): WorkingCopyNodeSpec | null {
	if (status.changedFileCount <= 0 || status.entries.length === 0) {
		return null;
	}
	switch (head.kind) {
		case "branch":
		case "detached": {
			return {
				parentCommitHash: head.commit,
				changedFileCount: status.changedFileCount,
			};
		}
		case "unborn": {
			return {
				parentCommitHash: null,
				changedFileCount: status.changedFileCount,
			};
		}
		default: {
			return assertNeverHead(head);
		}
	}
}

export function formatWorkingCopyRowLabel(changedFileCount: number): string {
	return changedFileCount === 1
		? "Working copy \u00B7 1 changed file"
		: `Working copy \u00B7 ${changedFileCount} changed files`;
}

// A partial unstage can turn a deletion into a modification at the same path.
export function workingCopyAnchor(entry: WorkingCopyEntry): string {
	return `${entry.side}:${entry.pathBytes.join(",")}`;
}

export function workingCopyEntryKey(entry: WorkingCopyEntry): string {
	return `${workingCopyAnchor(entry)}:${entry.changeType}:${entry.oldPathBytes?.join(",") ?? ""}`;
}

export function isConflictedEntry(entry: WorkingCopyEntry): boolean {
	return entry.conflicted || entry.changeType === "conflicted";
}

export function isDiscardableUnstagedEntry(entry: WorkingCopyEntry): boolean {
	if (entry.side !== "unstaged" || isConflictedEntry(entry)) {
		return false;
	}
	if (
		entry.changeType === "renamed" ||
		entry.changeType === "copied" ||
		entry.oldPathBytes !== null
	) {
		return false;
	}
	if (
		entry.changeType === "untracked" &&
		(entry.pathBytes.at(-1) === 47 || entry.path.endsWith("/"))
	) {
		return false;
	}
	return true;
}

export function partitionWorkingCopyEntries(
	entries: ReadonlyArray<WorkingCopyEntry>,
): {
	readonly unstaged: ReadonlyArray<WorkingCopyEntry>;
	readonly staged: ReadonlyArray<WorkingCopyEntry>;
} {
	const unstaged: Array<WorkingCopyEntry> = [];
	const staged: Array<WorkingCopyEntry> = [];
	for (const entry of entries) {
		switch (entry.side) {
			case "unstaged": {
				unstaged.push(entry);
				break;
			}
			case "staged": {
				staged.push(entry);
				break;
			}
			default: {
				assertNeverSide(entry.side);
			}
		}
	}
	return { unstaged, staged };
}

export function describeWorkingCopyChangeType(
	changeType: WorkingCopyChangeType,
): {
	readonly code: "A" | "M" | "D" | "R" | "C" | "T" | "U" | "!";
	readonly label: string;
	readonly badgeClass: string;
} {
	switch (changeType) {
		case "added": {
			return { code: "A", label: "Added", badgeClass: "file-status-added" };
		}
		case "modified": {
			return {
				code: "M",
				label: "Modified",
				badgeClass: "file-status-modified",
			};
		}
		case "deleted": {
			return { code: "D", label: "Deleted", badgeClass: "file-status-deleted" };
		}
		case "renamed": {
			return { code: "R", label: "Renamed", badgeClass: "file-status-renamed" };
		}
		case "copied": {
			return { code: "C", label: "Copied", badgeClass: "file-status-renamed" };
		}
		case "typeChanged": {
			return {
				code: "T",
				label: "Type changed",
				badgeClass: "file-status-modified",
			};
		}
		case "untracked": {
			return {
				code: "U",
				label: "Untracked",
				badgeClass: "file-status-untracked",
			};
		}
		case "conflicted": {
			return {
				code: "!",
				label: "Conflicted",
				badgeClass: "file-status-conflicted",
			};
		}
		default: {
			return assertNeverChangeType(changeType);
		}
	}
}
