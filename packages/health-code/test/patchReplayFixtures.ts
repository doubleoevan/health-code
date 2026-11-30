import type { InspectionModels, InspectionOptionsV2 } from "../src/agentContracts.ts"
import type { CheckResult } from "../src/contracts.ts"

// the inspected commit, the original test and a passing check
export const base = "a".repeat(40)
const oldTest = 'test("behavior", () => expect(api()).toBe("old"))'
export const green: CheckResult = { status: "passed", evidence: [] }

// a typecheck whose error already exists on the original commit
export const typeError: CheckResult = {
	status: "failed",
	evidence: [],
	failingTests: [{ workspace: ".", file: "other.ts", name: "TS2322: Type mismatch." }],
}
export const failed: CheckResult = {
	status: "failed",
	evidence: [],
	failingTests: [{ file: "widget.test.ts", workspace: ".", name: "behavior" }],
	attempts: [
		{ status: "failed", failingTests: [] },
		{ status: "failed", failingTests: [] },
	],
}
export const origin = {
	"package.json": '{"dependencies":{"widget":"1.0.0"}}',
	"package-lock.json": "lock",
	"index.ts": "const answer = oldApi()",
	"widget.test.ts": oldTest,
}
export const scope = { complete: true, findings: [], destinations: ["registry.npmjs.org"] }

// select install and dependency changes for replay
export type PatchReplay =
	| "install-break"
	| "type-errors"
	| "new-type-error"
	| "unresolved-lock"
	| "new-test"
	| "dependency"

	// select dependencies that move together
	| "linked"
	| "linked-downgrade"
	| "linked-duplicate"
	| "linked-conflict"

	// select dependency changes the supervisor rejects
	| "undeclared"
	| "new-hook"

	// select the repair result or credential and network failure
	| "passes"
	| "repair"
	| "test"
	| "decline"
	| "binding"
	| "new-host"

	// select an export past the Patch size limit, a repair cost limit before or after a turn with a new type error, or
	// a one-turn limit
	| "oversized-patch"
	| "cost-limit"
	| "cost-limit-after-turn"
	| "turn-limit"

// identify replays that upgrade dependencies alongside the target
function isLinkedReplay(mode: PatchReplay): boolean {
	return mode.startsWith("linked")
}

// list the dependencies the fixture reply asks to change
function toRequestedDependencies(mode: PatchReplay): { name: string; version: string; reason: string }[] {
	if (isLinkedReplay(mode)) {
		const version = mode === "linked-downgrade" ? "0.9.0" : "2.0.0"
		const names = mode === "linked-duplicate" ? ["linked-a", "linked-a"] : ["linked-a", "linked-b"]
		const linkedDependencies = names.map((name) => ({ name, version, reason: "Move with widget" }))

		// list the target at its upgraded version alongside the linked set
		return mode === "linked"
			? [{ name: "widget", version: "2.0.0", reason: "Keep the target" }, ...linkedDependencies]
			: linkedDependencies
	}

	// add a dependency the project does not declare
	return ["dependency", "undeclared", "new-hook"].includes(mode)
		? [{ name: "replacement", version: "2.0.0", reason: "Replace the removed module" }]
		: []
}

/**
 * Returns the original tree, which declares the linked dependencies only for their replays.
 */
export function toOriginalTree(mode: PatchReplay): typeof origin {
	const linked = '{"dependencies":{"widget":"1.0.0","linked-a":"^1.0.0","linked-b":"^1.0.0"}}'
	return isLinkedReplay(mode) ? { ...origin, "package.json": linked } : { ...origin }
}

/**
 * Lists the dependency versions after the requested dependency change.
 */
export function toRefreshedVersions(mode: PatchReplay): Record<string, string> {
	return isLinkedReplay(mode) ? { "linked-a": "2.0.0", "linked-b": "2.0.0" } : { replacement: "2.0.0" }
}

/**
 * Lists the linked dependency versions before the upgrade.
 */
export function toLinkedSources(mode: PatchReplay): Record<string, Record<string, string>> {
	return isLinkedReplay(mode) ? { "linked-a": { ".": "1.0.0" }, "linked-b": { ".": "1.0.0" } } : {}
}

/**
 * Sets the attempt limits of the limit replays. One fixture turn charges 32,001 of the 64,002 microdollars, which
 * leaves less than any second turn reserves.
 */
export function toReplayLimits(mode: PatchReplay): InspectionOptionsV2["limits"] {
	const repair = {
		"cost-limit": { maxCostUsd: 0.000001 },
		"cost-limit-after-turn": { maxCostUsd: 0.064002 },
		"turn-limit": { maxTurns: 1 },
	}
	return mode in repair ? { agent: { repair: repair[mode as keyof typeof repair] } } : undefined
}

/**
 * Builds the fixture repair reply for a replay.
 */
export function toRepairReply(mode: PatchReplay): {
	text: string
	modelId: string
	inputTokens: number
	outputTokens: number
} {
	// choose a production edit or a change to the test expectation
	const change =
		mode === "test"
			? { file: "widget.test.ts", search: '"old"', replacement: '"new"' }
			: { file: "index.ts", search: "oldApi()", replacement: "newApi()" }
	return {
		text: JSON.stringify({
			reason: "Adapt the changed API",

			// cite the behavior change when proposing a test edit
			behaviorChange:
				mode === "test"
					? { source: "https://example.org/notes", quote: "api now returns new instead of old", symbol: "api" }
					: undefined,
			dependencies: toRequestedDependencies(mode),

			// vary the proposed edit set to cover a declined repair and added coverage
			edits:
				mode === "decline"
					? []
					: mode === "new-test"
						? [
								change,
								{
									file: "added.test.ts",
									contents:
										'import { test, expect } from "bun:test"\ntest("new behavior", () => expect(newApi()).toBe("new"))',
								},
							]
						: [change],
		}),
		modelId: "fixture",
		inputTokens: 1,

		// charge the most a turn may answer when the cost limit must end the attempt after it
		outputTokens: mode === "cost-limit-after-turn" ? 32_000 : 1,
	}
}

// price the four model roles using the same fixture rates
const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, maxInputTokens: 32000 }
const route = {
	protocol: "anthropic" as const,
	baseUrl: "https://model.example/v1",
	modelId: "fixture",
	credential: { name: "stored", header: "x-api-key", valueTemplate: `\${credential}` },
	pricing,
}

// reject unexpected requests to the host model
const host = {
	model: {
		modelId: "fixture",
		specificationVersion: "v4" as const,
		provider: "fixture",
		supportedUrls: {},
		async doStream(): Promise<never> {
			throw Error("Unexpected host call")
		},
		async doGenerate(): Promise<never> {
			throw Error("Unexpected host call")
		},
	},
	pricing,
}
// the four model roles the replayed engine runs
export const fixtureModels = {
	releaseSummary: host,
	featureMatch: host,
	repair: route,
	featureAdoption: route,
} satisfies InspectionModels
