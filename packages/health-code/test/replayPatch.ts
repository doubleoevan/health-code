import assert from "node:assert/strict"
import type { CodeFeatureMatch, UpgradeReportV2 } from "../src/agentContracts.ts"
import { NodeAdapter } from "../src/checks/checkProject.ts"
import { InspectionContext } from "../src/collectEvents.ts"
import { type CheckResult, type InspectionReport, PatchOutputTooLargeError } from "../src/contracts.ts"
import { ModelInspection } from "../src/inspection/inspectModels.ts"
import { limitSettings } from "../src/limitSettings.ts"
import { evaluatePatch } from "../src/patches/evaluatePatch.ts"
import { toPatchExportBytes } from "../src/patches/toPatchExportBytes.ts"
import type { PatchEvidence, PatchVerificationInputs } from "../src/patches/verifyCandidate.ts"
import { createFakeSandboxProvider } from "../src/sandbox/createFakeSandboxProvider.ts"
import { registryHosts } from "../src/sandbox/networkPolicy.ts"
import {
	base,
	failed,
	fixtureModels,
	green,
	origin,
	type PatchReplay,
	scope,
	toLinkedSources,
	toOriginalTree,
	toRefreshedVersions,
	toRepairReply,
	toReplayLimits,
	typeError,
} from "./patchReplayFixtures.ts"

/**
 * Replays one Patch evaluation against an in-memory project and a simulated package manager. `toFlakyFile` names
 * the test file a test run fails, if any.
 */
export async function replayPatch(
	mode: PatchReplay,
	{
		adoption,
		toFlakyFile,
	}: {
		adoption?: "simplify" | "decline" | "no-benefit"
		toFlakyFile?: (context: InspectionContext) => string | undefined
	} = {},
): Promise<{
	report: UpgradeReportV2
	starts: number
	modelInspection: ModelInspection
	adapter: NodeAdapter
	inspectionReport: InspectionReport
	workingTreeReadCount: number
}> {
	// replay a repair reply and optionally a feature adoption reply
	const reply = toRepairReply(mode)
	const provider = createFakeSandboxProvider({
		commit: base,
		commands: [],
		verifiedStub: mode !== "binding",
		agentReplies: adoption
			? [
					reply,
					{
						...reply,
						text: JSON.stringify({
							reason: "Reuse the new default",
							edits:
								adoption === "decline"
									? []
									: [
											{
												file: "index.ts",
												contents: adoption === "no-benefit" ? "const result = newApi()" : "const answer = 2",
											},
										],
						}),
					},
				]
			: [reply],
	})

	// prepare the synthetic checkout with registry access
	const sandbox = await provider.createSandbox("fixture", { timeoutMs: 1000 })
	await provider.setNetworkPolicy(sandbox, registryHosts, { timeoutMs: 1000 })
	let restoredTip: string | undefined
	let workingTreeReadCount = 0
	const start = toOriginalTree(mode)
	let tree: Record<string, string> = { ...start }
	const history = new Map([[base, { ...tree }]])

	// track edits separately from committed file snapshots
	provider.patchWorkspace = async (_, request, operation): Promise<string | null> => {
		switch (request.kind) {
			case "verify":
				assert.deepEqual(tree, history.get(request.tip))
				return request.tip

			// restore a saved tree before checking or modifying a candidate
			case "restore":
				restoredTip = request.tip
				tree = { ...history.get(request.tip) }
				return null
			case "read":
				workingTreeReadCount += request.revision ? 0 : 1
				return (request.revision ? history.get(request.revision) : tree)?.[request.file] ?? null

			// stage edits in the in-memory tree
			case "edit":
				tree[request.file] = request.contents
				return null
			case "commit": {
				// construct a commit from the selected files and its parent
				restoredTip = undefined
				const sha = history.size.toString(16).padStart(40, "0")
				const next = { ...history.get(request.parent) }
				for (const path of request.files) {
					const contents = tree[path]
					assert.ok(contents)
					next[path] = contents
				}

				// save the resulting tree under its synthetic commit id
				history.set(sha, next)
				return sha
			}
			case "order":
				throw new Error("Unexpected fixture reordering")

			// export a fixture mailbox for the verified history
			case "export":
				if (mode === "oversized-patch") {
					assert.equal(operation.maxOutputBytes, toPatchExportBytes(limitSettings.patchSize.defaultValue))
					throw new PatchOutputTooLargeError()
				}
				return "From fixture\nSubject: [PATCH] verified\n"
		}
	}

	// connect the model inspection and adapter to the fake sandbox
	const options = { repositoryUrl: "https://github.com/example/project", sandboxProvider: provider }
	const context = new InspectionContext(options)
	const modelInspection = new ModelInspection({ ...options, limits: toReplayLimits(mode), models: fixtureModels })
	const adapter = new NodeAdapter(context, sandbox)
	const sources = toLinkedSources(mode)
	adapter.project = { manager: "npm", version: "1", sources, skipped: [], typecheck: "check", environment: [] }

	// seed the upgrade report with the chosen initial failure
	const installBreak = mode === "install-break" || mode === "unresolved-lock"
	const initialFailure = mode === "passes" || mode === "new-host" ? green : failed
	const report: UpgradeReportV2 = {
		dependency: "widget",
		to: "2.0.0",
		from: { ".": "1.0.0" },
		kind: "major",
		install: installBreak ? failed : green,
		typecheck: green,
		tests: installBreak ? { status: "untested", reason: "install failed", evidence: [] } : initialFailure,
		result: initialFailure,
		observation: scope,
		verdict: "Untested",
		newDependencies: [],
		modelUsage: [],
		featureMatches: [],
		patches: [],
		installSize: {},
		locators: [
			{ file: "widget.test.ts", line: 1, url: options.repositoryUrl + "/blob/" + base + "/widget.test.ts#L1" },
		],
		releaseSummary: { text: "Return value changed.", sources: ["https://example.org/notes"] },
	}
	const baseline: PatchVerificationInputs = {
		projectFilePaths: Object.keys(origin),
		cases: [["widget.test.ts", "behavior", "passed"]],
		lifecycleHookSignatures: [],
		testFileErrors: [],
	}

	// derive test behavior from the installed version and working tree
	const version = (): string => JSON.parse(tree["package.json"] ?? "{}").dependencies.widget
	const passes = (): boolean => {
		if (mode === "test") {
			return tree["widget.test.ts"]?.includes('"new"') === (version() === "2.0.0")
		}

		// recognize a successful production repair or feature adoption
		return (
			mode === "passes" ||
			mode === "new-host" ||
			tree["index.ts"]?.includes("newApi()") === true ||
			tree["index.ts"] === "const answer = 2"
		)
	}

	// restore the original tree for each clean trial
	adapter.resetProject = async (): Promise<void> => {
		tree = { ...start }
	}

	// replay the upgrade install and its observed network scope
	adapter.bumpDependency = async () => {
		tree["package.json"] = (tree["package.json"] ?? "").replace('"widget":"1.0.0"', '"widget":"2.0.0"')
		return { check: installBreak ? failed : green, observation: scope }
	}

	// simulate offline lockfile recovery after a broken install
	adapter.resolveLock = async () => {
		assert.equal(version(), "2.0.0")
		tree["package-lock.json"] = mode === "install-break" ? "widget@2.0.0" : ""
		return { check: mode === "install-break" ? green : failed, observation: scope }
	}
	adapter.refreshInstallation = async () => {
		// check the refreshed manifest against the restored candidate
		assert.ok(restoredTip, "Dependency refresh requires a restored candidate")
		const expected = { ...history.get(restoredTip) }
		const manifest = JSON.parse(expected["package.json"] ?? "{}")
		Object.assign(manifest.dependencies, toRefreshedVersions(mode))
		assert.deepEqual(JSON.parse(tree["package.json"] ?? "{}"), manifest)
		assert.deepEqual(tree, { ...expected, "package.json": tree["package.json"] })

		// inject an undeclared change for patch verification
		restoredTip = undefined
		if (mode === "undeclared") {
			tree["package.json"] = JSON.stringify({
				...JSON.parse(tree["package.json"] ?? "{}"),
				dependencies: { widget: "2.0.0", surprise: "1.0.0" },
			})
		}

		// name the conflict before npm's closing advice
		if (mode === "linked-conflict") {
			const stderr = `npm error Conflicting peer dependency: linked-b@3.0.0\n${"npm error advice\n".repeat(60)}`
			const command = { stdout: "", stderr, exitCode: 1, durationMs: 1, stdoutTruncated: false, stderrTruncated: false }
			return { check: { ...failed, evidence: [command] }, observation: scope }
		}
		return { check: green, observation: scope }
	}

	// replay clean installation and typecheck evidence
	adapter.install = async (): Promise<CheckResult> => {
		adapter.lastObservation = scope
		return green
	}
	adapter.typecheck = async (): Promise<CheckResult> =>
		["type-errors", "new-type-error", "cost-limit-after-turn", "turn-limit"].includes(mode) ? typeError : green

	// return the test outcome and observed destinations for the current tree
	let flakyFile: string | undefined
	adapter.test = async (): Promise<CheckResult> => {
		flakyFile = toFlakyFile?.(context) || undefined
		adapter.lastObservation = mode === "new-host" ? { ...scope, destinations: ["registry.yarnpkg.com"] } : scope
		return passes() && !flakyFile ? green : failed
	}
	adapter.data = async (args): Promise<unknown> => {
		// report the installed version for project discovery
		if (args[0] === "detect") {
			return { sources: { widget: { ".": version() } } }
		}

		// expose the simulated lifecycle hook when requested
		const hooks = mode === "new-hook" ? ["new postinstall"] : []
		if (args[0] === "lifecycle") {
			return hooks
		}

		// build the case inventory from the current tree
		const cases: PatchVerificationInputs["cases"] = [
			["widget.test.ts", "behavior", passes() && flakyFile !== "widget.test.ts" ? "passed" : "failed"],
		]
		if (tree["added.test.ts"]) {
			cases.push(["added.test.ts", "new behavior", flakyFile === "added.test.ts" ? "failed" : "passed"])
		}
		return { files: baseline.projectFilePaths, hooks, cases, testFileErrors: baseline.testFileErrors }
	}

	// assemble inspected usage and Baseline inputs for patch evaluation
	const inspectionReport = {
		repository: { url: options.repositoryUrl, commit: base },
		baseline: { install: green, typecheck: mode === "type-errors" ? typeError : green, tests: green },
	} as InspectionReport
	const evidence: PatchEvidence = {
		report,
		inspectionReport,
		adapter,
		context,
		sandbox,
		baseInstall: scope,
		baseTests: scope,
		baselinePatchVerificationInputs: baseline,
		releaseNotes: [
			{ source: "https://example.org/notes", text: "api now returns new instead of old", workspaces: ["."] },
		],
		usage: {
			changelog: "",
			unresolved: [],
			usage: [
				{
					file: "index.ts",
					symbol: adoption === "simplify" ? "newApi" : "oldApi",
					line: 1,
					workspace: ".",
					text: origin["index.ts"],
				},
			],
		},
	}
	await evaluatePatch(modelInspection, evidence)

	// evaluate the ranked feature against the accepted upgrade
	if (adoption) {
		const match: CodeFeatureMatch = {
			feature: "Use the new default",
			source: "release",
			location: { file: "index.ts", line: 1 },
			kind: "deprecated",
			disposition: "ranked",
		}
		report.featureMatches.push(match)
		await evaluatePatch(modelInspection, evidence, match)
	}
	return {
		report,
		modelInspection,
		adapter,
		inspectionReport,
		workingTreeReadCount,
		starts: modelInspection.timeline.filter(
			(event) => event.type === "sandbox.event" && event.action === "agent-started",
		).length,
	}
}
