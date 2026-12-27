import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
	CheckoutTargetSchema,
	DeleteLocalBranchResultSchema,
	DeleteWorktreeAndBranchResultSchema,
	LocalBranchDeletePlanSchema,
	WorktreeDeleteOfferSchema,
	RemoteBranchDeletePlanSchema,
} from "../branches";
import { CommandErrorSchema } from "../ipc/command-error";

export const branchContextMenuPillOpenerRef = Html.ref(
	"BranchContextMenuPillOpener",
	"span",
);
export const branchContextMenuOverflowOpenerRef = Html.ref(
	"BranchContextMenuOverflowOpener",
	"button",
);

export const BranchDialogState = UiSchema.TaggedEnum({
	CreateBranch: {
		commitHash: Schema.String,
		commitSubject: Schema.String,
		initialName: Schema.String,
		initialError: Schema.NullOr(Schema.String),
	},
	DeleteBranch: {
		branchName: Schema.String,
		initialPlan: Schema.NullOr(LocalBranchDeletePlanSchema),
		confirmationChanged: Schema.Boolean,
	},
	DeleteRemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		initialPlan: Schema.NullOr(RemoteBranchDeletePlanSchema),
		confirmationChanged: Schema.Boolean,
	},
	CheckoutBlocked: {
		target: CheckoutTargetSchema,
		error: CommandErrorSchema,
	},
});
export type BranchDialogState = typeof BranchDialogState.Type;

export const BranchContextMenuOpener = UiSchema.TaggedEnum({
	Commit: { commitHash: Schema.String },
	LocalBranch: {
		branchName: Schema.String,
		isLossyName: Schema.Boolean,
		commitHash: Schema.String,
	},
	RemoteBranch: {
		remote: Schema.String,
		branch: Schema.String,
		commitHash: Schema.String,
	},
});
export type BranchContextMenuOpener = typeof BranchContextMenuOpener.Type;

export function matchesLocalBranchOpener(
	opener: BranchContextMenuOpener | null | undefined,
	commitHash: string | undefined,
	branchName: string,
	isLossyName: boolean,
): boolean {
	if (opener === null || opener === undefined || commitHash === undefined) {
		return false;
	}
	return BranchContextMenuOpener.match(opener, {
		Commit: () => false,
		LocalBranch: (target) =>
			target.commitHash === commitHash &&
			target.branchName === branchName &&
			target.isLossyName === isLossyName,
		RemoteBranch: () => false,
	});
}

export function matchesRemoteBranchOpener(
	opener: BranchContextMenuOpener | null | undefined,
	commitHash: string | undefined,
	remote: string,
	branch: string,
): boolean {
	if (opener === null || opener === undefined || commitHash === undefined) {
		return false;
	}
	return BranchContextMenuOpener.match(opener, {
		Commit: () => false,
		LocalBranch: () => false,
		RemoteBranch: (target) =>
			target.commitHash === commitHash &&
			target.remote === remote &&
			target.branch === branch,
	});
}

export const BranchErrorSchema = Schema.Struct({
	action: Schema.String,
	error: CommandErrorSchema,
	note: Schema.NullOr(Schema.String),
});

export const branchDeleteViewMessages = {
	ConfirmedDeleteBranch: {
		branchName: Schema.String,
		expectedTipHash: Schema.String,
		expectedUnreachableCommitCount: Schema.Finite,
	},
	SucceededDeleteBranch: { result: DeleteLocalBranchResultSchema },
	FailedDeleteBranch: { error: CommandErrorSchema },
	ConfirmedDeleteWorktree: {
		branchName: Schema.String,
		offer: WorktreeDeleteOfferSchema,
	},
	SucceededDeleteWorktree: { result: DeleteWorktreeAndBranchResultSchema },
	FailedDeleteWorktree: { error: CommandErrorSchema },
};
