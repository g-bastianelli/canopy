import { Schema } from "effect";
import { Component } from "effect/ui";
import type { RepositoryId } from "../ipc/bindings";

export const OperationStateValue = Schema.Struct({
	runningByRepository: Schema.Record(Schema.String, Schema.String),
	completedRevisionByRepository: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Finite),
	),
});
export type OperationStateValue = typeof OperationStateValue.Type;

export interface OperationGate {
	readonly busy: boolean;
	readonly operation: string | null;
}

/**
 * Shared key for reading the per-repository operation gate and completed
 * operation revisions across tabs (AC-071, AC-016).
 */
export const OperationStateKey = Component.sharedKey({
	name: "OperationState",
	schema: OperationStateValue,
});

export function readOperationGate(
	state: OperationStateValue,
	repositoryId: RepositoryId,
): OperationGate {
	const operation = state.runningByRepository[repositoryId] ?? null;
	return {
		busy: operation !== null,
		operation,
	};
}

export function readCompletedOperationRevision(
	state: OperationStateValue,
	repositoryId: RepositoryId,
): number {
	return state.completedRevisionByRepository?.[repositoryId] ?? 0;
}
