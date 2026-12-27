import { Schema } from "effect";
import type {
	BranchNameValidation,
	CheckoutBranchResult,
	CheckoutTarget,
	CreateBranchResult,
	DeleteLocalBranchResult,
	DeleteRemoteBranchResult,
	DeleteWorktreeAndBranchResult,
	LocalBranchDeletePlan,
	RemoteBranchDeletePlan,
	StashAndSwitchResult,
	WorktreeDeleteOffer,
} from "../ipc/bindings";
import { isCommandError, isRecord } from "../ipc/command-error";
import { isStashEntry } from "../working-copy";
import { isParadevWorkspace } from "../worktrees";

function isStringOrNull(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isBranchNameValidation(value: unknown): value is BranchNameValidation {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "valid") {
		return true;
	}
	return (
		(value["kind"] === "invalidName" || value["kind"] === "alreadyExists") &&
		typeof value["reason"] === "string"
	);
}

function isCreateBranchResult(value: unknown): value is CreateBranchResult {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "created") {
		return typeof value["commit"] === "string";
	}
	return (
		(value["kind"] === "invalidName" || value["kind"] === "alreadyExists") &&
		typeof value["reason"] === "string"
	);
}

function isWorktreeDeleteOffer(value: unknown): value is WorktreeDeleteOffer {
	return (
		isRecord(value) &&
		typeof value["worktreePath"] === "string" &&
		isStringOrNull(value["paradevWorkspaceId"]) &&
		typeof value["tipHash"] === "string" &&
		typeof value["unreachableCommitCount"] === "number"
	);
}

function isRefusedWorktreeFields(value: Record<string, unknown>): boolean {
	return (
		typeof value["branch"] === "string" &&
		typeof value["worktreeName"] === "string" &&
		isStringOrNull(value["worktreePath"]) &&
		typeof value["worktreeIsMissing"] === "boolean" &&
		(value["paradevWorkspace"] === null ||
			isParadevWorkspace(value["paradevWorkspace"])) &&
		(value["worktreeDelete"] === null ||
			isWorktreeDeleteOffer(value["worktreeDelete"]))
	);
}

function isDeletedBranchFields(value: Record<string, unknown>): boolean {
	return (
		value["configCleanupError"] === null ||
		isCommandError(value["configCleanupError"])
	);
}

function isLocalBranchDeletePlan(
	value: unknown,
): value is LocalBranchDeletePlan {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "confirm") {
		return (
			typeof value["tipHash"] === "string" &&
			typeof value["unreachableCommitCount"] === "number"
		);
	}
	if (value["kind"] === "refusedCurrentBranch") {
		return true;
	}
	return (
		value["kind"] === "refusedCheckedOutInWorktree" &&
		isRefusedWorktreeFields(value)
	);
}

function isDeleteLocalBranchResult(
	value: unknown,
): value is DeleteLocalBranchResult {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "deleted") {
		return isDeletedBranchFields(value);
	}
	if (value["kind"] === "refusedCurrentBranch") {
		return true;
	}
	if (value["kind"] === "confirmationChanged") {
		return (
			typeof value["tipHash"] === "string" &&
			typeof value["unreachableCommitCount"] === "number"
		);
	}
	return (
		value["kind"] === "refusedCheckedOutInWorktree" &&
		isRefusedWorktreeFields(value)
	);
}

function isDeleteWorktreeAndBranchResult(
	value: unknown,
): value is DeleteWorktreeAndBranchResult {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "deleted") {
		return isDeletedBranchFields(value);
	}
	return value["kind"] === "branchKept" && isCommandError(value["error"]);
}

function isRemoteBranchDeletePlan(
	value: unknown,
): value is RemoteBranchDeletePlan {
	if (
		!isRecord(value) ||
		typeof value["remote"] !== "string" ||
		typeof value["branch"] !== "string"
	) {
		return false;
	}
	if (value["kind"] === "confirm") {
		return (
			typeof value["remoteBranch"] === "string" &&
			typeof value["tipHash"] === "string" &&
			typeof value["unreachableCommitCount"] === "number" &&
			Number.isFinite(value["unreachableCommitCount"])
		);
	}
	return value["kind"] === "refusedDefaultBranch";
}

function isDeleteRemoteBranchResult(
	value: unknown,
): value is DeleteRemoteBranchResult {
	if (
		!isRecord(value) ||
		typeof value["remote"] !== "string" ||
		typeof value["branch"] !== "string"
	) {
		return false;
	}
	if (value["kind"] === "deleted" || value["kind"] === "refusedDefaultBranch") {
		return true;
	}
	return (
		value["kind"] === "confirmationChanged" &&
		typeof value["remoteBranch"] === "string" &&
		typeof value["tipHash"] === "string" &&
		typeof value["unreachableCommitCount"] === "number" &&
		Number.isFinite(value["unreachableCommitCount"])
	);
}

function isCheckoutTarget(value: unknown): value is CheckoutTarget {
	if (!isRecord(value)) {
		return false;
	}
	if (value["kind"] === "local") {
		return typeof value["branch"] === "string";
	}
	return (
		value["kind"] === "remote" &&
		typeof value["remote"] === "string" &&
		typeof value["branch"] === "string"
	);
}

function isCheckoutBranchResult(value: unknown): value is CheckoutBranchResult {
	return (
		isRecord(value) &&
		typeof value["branch"] === "string" &&
		isStringOrNull(value["createdTracking"]) &&
		(value["hookError"] === null || isCommandError(value["hookError"]))
	);
}

function isStashAndSwitchResult(value: unknown): value is StashAndSwitchResult {
	if (!isRecord(value) || typeof value["branch"] !== "string") {
		return false;
	}
	if (value["kind"] === "switched") {
		return (
			isStringOrNull(value["createdTracking"]) &&
			(value["stash"] === null || isStashEntry(value["stash"])) &&
			(value["hookError"] === null || isCommandError(value["hookError"]))
		);
	}
	return (
		value["kind"] === "switchFailedAfterStash" &&
		isStashEntry(value["stash"]) &&
		isCommandError(value["error"])
	);
}

export const BranchNameValidationSchema = Schema.declare<BranchNameValidation>(
	isBranchNameValidation,
);
export const CreateBranchResultSchema =
	Schema.declare<CreateBranchResult>(isCreateBranchResult);
export const LocalBranchDeletePlanSchema =
	Schema.declare<LocalBranchDeletePlan>(isLocalBranchDeletePlan);
export const DeleteLocalBranchResultSchema =
	Schema.declare<DeleteLocalBranchResult>(isDeleteLocalBranchResult);
export const WorktreeDeleteOfferSchema = Schema.declare<WorktreeDeleteOffer>(
	isWorktreeDeleteOffer,
);
export const DeleteWorktreeAndBranchResultSchema =
	Schema.declare<DeleteWorktreeAndBranchResult>(
		isDeleteWorktreeAndBranchResult,
	);
export const RemoteBranchDeletePlanSchema =
	Schema.declare<RemoteBranchDeletePlan>(isRemoteBranchDeletePlan);
export const DeleteRemoteBranchResultSchema =
	Schema.declare<DeleteRemoteBranchResult>(isDeleteRemoteBranchResult);
export const CheckoutTargetSchema =
	Schema.declare<CheckoutTarget>(isCheckoutTarget);
export const CheckoutBranchResultSchema = Schema.declare<CheckoutBranchResult>(
	isCheckoutBranchResult,
);
export const StashAndSwitchResultSchema = Schema.declare<StashAndSwitchResult>(
	isStashAndSwitchResult,
);
