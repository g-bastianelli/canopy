import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { REPOSITORY_EVENTS } from "./bindings";
import type { CommandError, FailureClass, RepositorySession } from "./bindings";

function assertNever(value: never): never {
	throw new Error(`Unexpected failure class: ${JSON.stringify(value)}`);
}

function formatFailureClass(failure: FailureClass): string {
	switch (failure.kind) {
		case "IndexLocked": {
			return `locked:${failure.lockPath}`;
		}
		case "Other": {
			return "other";
		}
		default: {
			return assertNever(failure);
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

describe("generated IPC bindings", () => {
	it("exposes the repository event channel constants", () => {
		expect(REPOSITORY_EVENTS).toEqual({
			repositoryChanged: "canopy://repository-changed",
			operationStarted: "canopy://operation-started",
			operationFinished: "canopy://operation-finished",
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
});
