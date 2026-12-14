import { Schema } from "effect";
import type {
	InteractiveRebaseAction,
	InteractiveRebaseCommit,
	InteractiveRebaseEntry,
} from "../ipc/bindings";
import { InteractiveRebaseActionSchema } from "./history-changes-ipc-schemas";

export const INTERACTIVE_REBASE_ACTIONS: ReadonlyArray<InteractiveRebaseAction> =
	["pick", "reword", "squash", "fixup", "drop"];

const InteractiveRebaseRowSchema = Schema.Struct({
	oid: Schema.String,
	shortOid: Schema.String,
	subject: Schema.String,
	originalMessage: Schema.String,
	authorName: Schema.String,
	action: InteractiveRebaseActionSchema,
	rewordMessage: Schema.String,
});
export type InteractiveRebaseRow = typeof InteractiveRebaseRowSchema.Type;

const SquashGroupMessageSchema = Schema.Struct({
	anchorOid: Schema.String,
	memberOids: Schema.Array(Schema.String),
	lastSquashOid: Schema.String,
	prefill: Schema.String,
	message: Schema.String,
	edited: Schema.Boolean,
});
type SquashGroupMessage = typeof SquashGroupMessageSchema.Type;

export const InteractiveRebaseListStateSchema = Schema.Struct({
	rows: Schema.Array(InteractiveRebaseRowSchema),
	squashMessagesByAnchor: Schema.Record(
		Schema.String,
		SquashGroupMessageSchema,
	),
});
export type InteractiveRebaseListState =
	typeof InteractiveRebaseListStateSchema.Type;

export interface RowCombineMetadata {
	readonly anchorOid: string | null;
	readonly isSquashHost: boolean;
	readonly isIntermediateSquash: boolean;
	readonly squashGroup: SquashGroupMessage | null;
	readonly combinedCommitCount: number;
}

interface RawGroup {
	readonly anchor: InteractiveRebaseRow;
	readonly messageParts: Array<string>;
	readonly memberOids: Array<string>;
	lastSquashOid: string | null;
	combinedCount: number;
}

function collectGroups(
	rows: ReadonlyArray<InteractiveRebaseRow>,
): ReadonlyArray<RawGroup> {
	const groups: Array<RawGroup> = [];
	let current: RawGroup | null = null;
	for (const row of rows) {
		switch (row.action) {
			case "drop": {
				break;
			}
			case "pick": {
				current = {
					anchor: row,
					messageParts: [row.originalMessage.trimEnd()],
					memberOids: [row.oid],
					lastSquashOid: null,
					combinedCount: 1,
				};
				groups.push(current);
				break;
			}
			case "reword": {
				current = {
					anchor: row,
					messageParts: [row.rewordMessage.trimEnd()],
					memberOids: [row.oid],
					lastSquashOid: null,
					combinedCount: 1,
				};
				groups.push(current);
				break;
			}
			case "squash": {
				if (current !== null) {
					current.messageParts.push(row.originalMessage.trimEnd());
					current.memberOids.push(row.oid);
					current.lastSquashOid = row.oid;
					current.combinedCount += 1;
				}
				break;
			}
			case "fixup": {
				if (current !== null) {
					current.memberOids.push(row.oid);
					current.combinedCount += 1;
				}
				break;
			}
		}
	}
	return groups;
}

function syncSquashGroups(
	rows: ReadonlyArray<InteractiveRebaseRow>,
	previous: Readonly<Record<string, SquashGroupMessage>>,
): InteractiveRebaseListState {
	const groups = collectGroups(rows);
	const nextSquashMessages: Record<string, SquashGroupMessage> = {};
	for (const group of groups) {
		if (group.lastSquashOid === null) {
			continue;
		}
		const prefill = group.messageParts.join("\n\n");
		const existing = previous[group.anchor.oid];
		const edited = existing !== undefined && existing.edited;
		nextSquashMessages[group.anchor.oid] = {
			anchorOid: group.anchor.oid,
			memberOids: group.memberOids,
			lastSquashOid: group.lastSquashOid,
			prefill,
			message: edited ? existing.message : prefill,
			edited,
		};
	}
	return {
		rows,
		squashMessagesByAnchor: nextSquashMessages,
	};
}

/** Builds the initial oldest-first list from inspected commits, all set to `pick` (AC-058). */
export function createInteractiveRebaseList(
	commits: ReadonlyArray<InteractiveRebaseCommit>,
): InteractiveRebaseListState {
	return {
		rows: commits.map((commit) => ({
			oid: commit.oid,
			shortOid: commit.shortOid,
			subject: commit.subject,
			originalMessage: commit.message,
			authorName: commit.authorName,
			action: "pick",
			rewordMessage: commit.message,
		})),
		squashMessagesByAnchor: {},
	};
}

/** Moves the entry at `index` one slot up or down and updates squash prefills (AC-058, AC-090). */
export function moveInteractiveRebaseRow(
	state: InteractiveRebaseListState,
	index: number,
	direction: "up" | "down",
): InteractiveRebaseListState {
	const targetIndex = direction === "up" ? index - 1 : index + 1;
	return reorderInteractiveRebaseRow(state, index, targetIndex);
}

/** Reorders an entry from `fromIndex` to `toIndex` and recomputes squash groups (AC-058, AC-090). */
export function reorderInteractiveRebaseRow(
	state: InteractiveRebaseListState,
	fromIndex: number,
	toIndex: number,
): InteractiveRebaseListState {
	if (
		fromIndex === toIndex ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= state.rows.length ||
		toIndex >= state.rows.length
	) {
		return state;
	}
	const nextRows = [...state.rows];
	const [moved] = nextRows.splice(fromIndex, 1);
	if (moved === undefined) {
		return state;
	}
	nextRows.splice(toIndex, 0, moved);
	return syncSquashGroups(nextRows, state.squashMessagesByAnchor);
}

/** Changes the action of one commit row and refreshes squash message prefills (AC-058, AC-090). */
export function setInteractiveRebaseAction(
	state: InteractiveRebaseListState,
	oid: string,
	action: InteractiveRebaseAction,
): InteractiveRebaseListState {
	const existing = state.rows.find((row) => row.oid === oid);
	if (existing === undefined || existing.action === action) {
		return state;
	}
	const nextRows = state.rows.map((row) =>
		row.oid === oid ? { ...row, action } : row,
	);
	return syncSquashGroups(nextRows, state.squashMessagesByAnchor);
}

/** Updates the edited message of a `reword` entry and refreshes any unedited squash prefill. */
export function setRewordMessage(
	state: InteractiveRebaseListState,
	oid: string,
	message: string,
): InteractiveRebaseListState {
	const nextRows = state.rows.map((row) =>
		row.oid === oid ? { ...row, rewordMessage: message } : row,
	);
	return syncSquashGroups(nextRows, state.squashMessagesByAnchor);
}

/** Updates the edited message of a combined squash commit anchored at `anchorOid` (AC-090). */
export function setSquashMessage(
	state: InteractiveRebaseListState,
	anchorOid: string,
	message: string,
): InteractiveRebaseListState {
	const existing = state.squashMessagesByAnchor[anchorOid];
	if (existing === undefined) {
		return state;
	}
	return {
		...state,
		squashMessagesByAnchor: {
			...state.squashMessagesByAnchor,
			[anchorOid]: {
				...existing,
				message,
				edited: true,
			},
		},
	};
}

/** Describes how each row participates in a squash/fixup combine group for rendering. */
export function describeRowCombineMetadata(
	state: InteractiveRebaseListState,
): ReadonlyMap<string, RowCombineMetadata> {
	const result = new Map<string, RowCombineMetadata>();
	const groupByAnchor = new Map(
		collectGroups(state.rows).map((group) => [group.anchor.oid, group]),
	);
	let currentAnchorOid: string | null = null;
	for (const row of state.rows) {
		if (row.action === "pick" || row.action === "reword") {
			currentAnchorOid = row.oid;
			result.set(row.oid, {
				anchorOid: row.oid,
				isSquashHost: false,
				isIntermediateSquash: false,
				squashGroup: state.squashMessagesByAnchor[row.oid] ?? null,
				combinedCommitCount: groupByAnchor.get(row.oid)?.combinedCount ?? 1,
			});
		} else if (row.action === "drop") {
			result.set(row.oid, {
				anchorOid: null,
				isSquashHost: false,
				isIntermediateSquash: false,
				squashGroup: null,
				combinedCommitCount: 0,
			});
		} else {
			const squashGroup =
				currentAnchorOid !== null
					? (state.squashMessagesByAnchor[currentAnchorOid] ?? null)
					: null;
			const isSquashHost =
				row.action === "squash" &&
				squashGroup !== null &&
				squashGroup.lastSquashOid === row.oid;
			result.set(row.oid, {
				anchorOid: currentAnchorOid,
				isSquashHost,
				isIntermediateSquash:
					row.action === "squash" && squashGroup !== null && !isSquashHost,
				squashGroup,
				combinedCommitCount:
					currentAnchorOid !== null
						? (groupByAnchor.get(currentAnchorOid)?.combinedCount ?? 0)
						: 0,
			});
		}
	}
	return result;
}

/** Returns why the interactive rebase cannot start yet, or `null` when valid (AC-088). */
export function validateInteractiveRebaseList(
	state: InteractiveRebaseListState,
): string | null {
	const first = state.rows[0];
	if (first === undefined) {
		return "No commits to rebase.";
	}
	if (first.action === "squash" || first.action === "fixup") {
		return "The first commit has no earlier commit to be combined with.";
	}
	let hasKeptAnchor = false;
	for (const row of state.rows) {
		if (row.action === "pick" || row.action === "reword") {
			hasKeptAnchor = true;
		} else if (
			(row.action === "squash" || row.action === "fixup") &&
			!hasKeptAnchor
		) {
			return "Cannot combine a commit when every earlier commit is dropped.";
		}
	}
	for (const row of state.rows) {
		if (row.action === "reword" && row.rewordMessage.trim().length === 0) {
			return "Enter a commit message for every reword entry.";
		}
	}
	for (const group of Object.values(state.squashMessagesByAnchor)) {
		if (group.message.trim().length === 0) {
			return "Enter a commit message for every combined squash commit.";
		}
	}
	return null;
}

/** Counts how many commits remain on the branch after applying the current list. */
export function countResultingCommits(
	state: InteractiveRebaseListState,
): number {
	return state.rows.filter(
		(row) => row.action === "pick" || row.action === "reword",
	).length;
}

function assertNeverAction(value: never): never {
	throw new Error(`Unexpected interactive rebase action: ${String(value)}`);
}

/** Builds the IPC todo entries sent to `start_interactive_rebase` (AC-059, AC-090). */
export function buildInteractiveRebaseEntries(
	state: InteractiveRebaseListState,
): ReadonlyArray<InteractiveRebaseEntry> {
	const metadata = describeRowCombineMetadata(state);
	return state.rows.map((row): InteractiveRebaseEntry => {
		switch (row.action) {
			case "pick":
			case "fixup":
			case "drop": {
				return { oid: row.oid, action: row.action, message: null };
			}
			case "reword": {
				return { oid: row.oid, action: "reword", message: row.rewordMessage };
			}
			case "squash": {
				const meta = metadata.get(row.oid);
				const message =
					meta !== undefined && meta.isSquashHost && meta.squashGroup !== null
						? meta.squashGroup.message
						: null;
				return { oid: row.oid, action: "squash", message };
			}
			default: {
				return assertNeverAction(row.action);
			}
		}
	});
}
