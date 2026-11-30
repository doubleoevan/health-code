import assert from "node:assert/strict"
import { test } from "node:test"
import type { UpgradeReportV2, Verdict } from "../src/agentContracts.ts"
import { type Baseline, type CheckResult, InspectionError } from "../src/contracts.ts"
import { selectFeatureMatches } from "../src/inspection/rankFeatureMatches.ts"
import { type LimitReached, toLimitReachedText } from "../src/limitReached.ts"
import type { PatchReplay } from "./patchReplayFixtures.ts"
import { replayPatch } from "./replayPatch.ts"

const verdicts: Record<PatchReplay, Verdict> = {
	dependency: "Fixed",
	linked: "Fixed",
	"linked-downgrade": "Can't fix",
	"linked-duplicate": "Can't fix",
	"linked-conflict": "Can't fix",
	"install-break": "Fixed",
	"type-errors": "Fixed",
	"new-type-error": "Can't fix",
	"unresolved-lock": "Can't fix",
	"new-test": "Fixed",
	undeclared: "Can't fix",
	"new-hook": "Can't fix",
	passes: "Passes as is",
	repair: "Fixed",
	test: "Fixed with test changes",
	decline: "Can't fix",
	binding: "Untested",
	"new-host": "Untested",
	"oversized-patch": "Can't fix",
	"cost-limit": "Untested",
	"cost-limit-after-turn": "Can't fix",
	"turn-limit": "Can't fix",
}

// the failure text a rejected linked upgrade must keep
const linkedUpgradeErrors: Record<string, RegExp> = {
	"linked-downgrade": /must be newer than its installed version/,
	"linked-duplicate": /can be requested once per turn/,
	"linked-conflict": /Conflicting peer dependency: linked-b@3\.0\.0/,
}
for (const [mode, verdict] of Object.entries(verdicts)) {
	test(`candidate replay ${mode} yields ${verdict}`, async () => {
		// check the verdict and patch count for each replay
		const { report, starts } = await replayPatch(mode as PatchReplay)
		assert.equal(report.verdict, verdict, report.diagnosis?.stopReason ?? "")
		assert.equal(
			report.patches.length,
			["passes", "repair", "test", "new-test", "dependency", "linked", "install-break", "type-errors"].includes(mode)
				? 1
				: 0,
		)

		// verify the stop reason when lockfile recovery fails
		if (mode === "unresolved-lock") {
			assert.equal(starts, 1)
			assert.match(report.diagnosis?.stopReason ?? "", /lockfile/)
		}

		// distinguish added test coverage from edits to existing expectations
		if (mode === "new-test") {
			assert.deepEqual(report.patches[0]?.verification?.addedCases, [{ file: "added.test.ts", name: "new behavior" }])
		}
		if (mode === "test") {
			assert.equal(report.patches[0]?.commits.at(-1)?.flag, "test")
		}

		// trace newly admitted dependencies to the patch commit
		if (mode === "dependency") {
			assert.equal(report.patches[0]?.commits[1]?.flag, "dependency")
			assert.equal(report.newDependencies[0]?.commit, report.patches[0]?.commits[1]?.sha)
			assert.equal(report.newDependencies[0]?.reason, "Replace the removed module")
		}

		// verify that linked dependencies share one commit and refuse older versions
		if (mode === "linked") {
			const commit = report.patches[0]?.commits[1]
			assert.equal(commit?.subject, "build: upgrade linked-a 2.0.0, linked-b 2.0.0")
			assert.deepEqual(
				report.newDependencies.map((entry) => [entry.name, entry.from, entry.commit]),
				["linked-a", "linked-b"].map((name) => [name, { ".": "1.0.0" }, commit?.sha]),
			)
		}

		// check the failure each linked attempt reports to the next agent turn
		assert.match(report.diagnosis?.actions.join() ?? "", linkedUpgradeErrors[mode] ?? /^/)

		// check that unexpected egress and unverified credentials limit the attempt
		if (mode === "new-host") {
			assert.match(report.diagnosis?.stopReason ?? "", /Final tests contacted new destinations: registry.yarnpkg.com/)
		}
		if (mode === "binding") {
			assert.equal(starts, 0)
		}
	})
}

test("an attempt whose time runs out inside its tests names the attempt limit", async () => {
	let isExpired = false
	const { report } = await replayPatch("repair", {
		toFlakyFile: (context) => {
			// end the attempt's window while its first tests run, as the check's timer would
			if (context.attemptEnd !== undefined && !isExpired) {
				isExpired = true
				context.attemptStarted = Date.now() - 10 * 60_000
				context.attemptEnd = Date.now() - 1
				throw new InspectionError("deadline", "Inspection interrupted")
			}
		},
	})

	// give the attempt's own reason, and record the repair limit, how long it ran and the setting that raises it
	const reason = "No verified repair within the attempt limits"
	assert.equal(report.verdict, "Can't fix")
	assert.equal(report.diagnosis?.stopReason, reason)
	assert.equal(report.diagnosis?.actions.at(-1), reason)
	assert.deepEqual(report.diagnosis?.limitReached, {
		limit: "repairTime",
		valueMs: 10 * 60_000,
		ranMs: report.diagnosis?.limitReached?.ranMs,
		setting: "HEALTH_CODE_REPAIR_MINUTES",
		option: "limits.agent.repair.maxDurationMs",
	})
})

test("a repair cost limit no turn fits gives Untested with the attempt's reason and records the limit", async () => {
	const { report } = await replayPatch("cost-limit")
	assert.equal(report.verdict, "Untested")
	assert.equal(report.diagnosis?.stopReason, "No verified repair within the attempt limits")
	assert.deepEqual(report.diagnosis?.limitReached, {
		limit: "repairCost",
		valueUsd: 0.000001,
		ranMs: report.diagnosis?.limitReached?.ranMs,
		setting: "HEALTH_CODE_REPAIR_COST_USD",
		option: "limits.agent.repair.maxCostUsd",
	})
})

test("a repair cost limit reached after a sent turn gives Can't fix and records the limit", async () => {
	const { report } = await replayPatch("cost-limit-after-turn")
	assert.equal(report.verdict, "Can't fix")
	assert.equal(report.diagnosis?.stopReason, "No verified repair within the attempt limits")
	assert.deepEqual(report.diagnosis?.limitReached, {
		limit: "repairCost",
		valueUsd: 0.064002,
		ranMs: report.diagnosis?.limitReached?.ranMs,
		setting: "HEALTH_CODE_REPAIR_COST_USD",
		option: "limits.agent.repair.maxCostUsd",
	})
})

test("the turn limit ends a repair with the attempt's reason and records the limit", async () => {
	const { report } = await replayPatch("turn-limit")
	assert.equal(report.verdict, "Can't fix")
	assert.equal(report.diagnosis?.stopReason, "No verified repair within the attempt limits")
	const reached = report.diagnosis?.limitReached
	assert.deepEqual(reached, {
		limit: "repairTurns",
		valueCount: 1,
		ranMs: reached?.ranMs,
		option: "limits.agent.repair.maxTurns",
	})

	// name the turn limit and the option that raises it below its limit ceiling
	assert.match(
		toLimitReachedText(reached as LimitReached),
		/^The repair attempt ran \d+ seconds? and reached its 1-turn limit\. Raise limits\.agent\.repair\.maxTurns to give it more\.$/,
	)
})

test("an export past the Patch size limit stops at the limit and names the option", async () => {
	const { report } = await replayPatch("oversized-patch")
	assert.equal(report.patches.length, 0)
	assert.equal(
		report.diagnosis?.stopReason,
		"The tested patch is larger than 16 MiB. Raise limits.maxPatchBytes to export it.",
	)
})

test("a rejected turn with no commit since the last read reads no source file again", async () => {
	// read the one source file once for the first rejection, and not again for the second
	const { workingTreeReadCount, report } = await replayPatch("new-hook")
	assert.equal(report.diagnosis?.actions.length, 2)
	assert.equal(workingTreeReadCount, 1)
})

test("the Final patch check gets its own window after a long attempt", async () => {
	const windows: number[] = []
	await replayPatch("repair", {
		toFlakyFile: (context) => {
			// leave the attempt 5 ms when its candidate is tested, then record what the next tests may use
			if (context.attemptEnd !== undefined) {
				context.attemptEnd = Date.now() + 5
			}
			windows.push(context.operation("tests").timeoutMs)
		},
	})
	assert.ok((windows.at(-1) ?? 0) > 60_000, windows.join(", "))
})

test("a new failure in the Final patch check is rerun once, and only a clean rerun exports the Patch", async () => {
	// fail the Final patch check's first test run, or every one of its runs
	for (const failingRunCount of [1, Infinity]) {
		let isAttemptSeen = false
		let failedRunCount = 0

		// fail a test run of the Final patch check once the attempt has ended
		const { report } = await replayPatch("repair", {
			toFlakyFile: (context) => {
				isAttemptSeen ||= context.attemptEnd !== undefined
				if (isAttemptSeen && context.attemptEnd === undefined && failedRunCount < failingRunCount) {
					failedRunCount++
					return "widget.test.ts"
				}
			},
		})

		// export a flake's Patch with the test recorded as unconfirmed, and nothing for a real failure
		if (failingRunCount === 1) {
			assert.equal(report.verdict, "Fixed")
			const unconfirmed = report.patches[0]?.verification?.unconfirmedCases
			assert.deepEqual(unconfirmed, [{ file: "widget.test.ts", name: "behavior" }])
		} else {
			// fail both of the Final patch check's runs
			assert.equal(failedRunCount, 2)
			assert.deepEqual([report.verdict, report.patches.length], ["Can't fix", 0])
		}
	}
})

test("a new failure in an Agent Attempt's check is rerun once before the turn is rejected", async () => {
	// fail the first test run inside the attempt only
	let failedRunCount = 0
	const { report, modelInspection } = await replayPatch("repair", {
		toFlakyFile: (context) => {
			if (context.attemptEnd !== undefined && failedRunCount === 0) {
				failedRunCount++
				return "widget.test.ts"
			}
		},
	})

	// keep the repair from its first turn and reject no turn
	assert.equal(failedRunCount, 1)
	assert.equal(report.verdict, "Fixed")
	const rejectedTurns = modelInspection.timeline.filter(
		(event) => event.type === "detail" && event.text.startsWith("Agent turn"),
	)
	assert.deepEqual(rejectedTurns, [])
})

test("a first run with a new failure that uses its full sized time still gets a complete rerun", async () => {
	// a Baseline whose quick steps size each later check to its floor
	const quickCheck: CheckResult = {
		status: "passed",
		evidence: [
			{ stdout: "", stderr: "", exitCode: 0, durationMs: 1000, stdoutTruncated: false, stderrTruncated: false },
		],
	}
	const baseline: Baseline = { install: quickCheck, typecheck: quickCheck, tests: quickCheck }

	// move the clock forward without waiting
	const realNow = Date.now
	let elapsedMs = 0
	Date.now = (): number => realNow() + elapsedMs
	try {
		// track the Final patch check's runs and the time its rerun's tests may use
		let isSized = false
		let isAttemptSeen = false
		let finalRunCount = 0
		let rerunTestsMs = 0
		let sizedTestsMs = 0
		const { report } = await replayPatch("repair", {
			toFlakyFile: (context) => {
				// finish setup and size the later checks before the Final patch check opens
				if (!isSized) {
					isSized = true
					context.setupComplete = true
					context.finishBaseline(baseline)
				}

				// act only on the Final patch check's runs, after the attempt ends
				isAttemptSeen ||= context.attemptEnd !== undefined
				if (!isAttemptSeen || context.attemptEnd !== undefined) {
					return undefined
				}
				finalRunCount++
				sizedTestsMs = context.stageLimitMs("tests")

				// use the first run's full sized time, two minutes more around it, and fail one test
				if (finalRunCount === 1) {
					elapsedMs += context.finalCheckRunMs() + 2 * 60_000
					return "widget.test.ts"
				}

				// use the rerun's full install and typecheck time, then record what its tests may use
				elapsedMs += context.finalCheckRunMs() - sizedTestsMs
				rerunTestsMs = context.operation("tests").timeoutMs
				return undefined
			},
		})

		// give the rerun's tests their whole sized time, and export the Patch with the flake recorded
		assert.equal(finalRunCount, 2)
		assert.ok(rerunTestsMs > sizedTestsMs - 1000, `${rerunTestsMs} of ${sizedTestsMs}`)
		assert.deepEqual([report.verdict, report.patches.length], ["Fixed", 1], report.diagnosis?.stopReason ?? "")
		assert.deepEqual(report.patches[0]?.verification?.unconfirmedCases, [{ file: "widget.test.ts", name: "behavior" }])
	} finally {
		Date.now = realNow
	}
})

test("two different flakes in the Final patch check export no Patch", async () => {
	// fail the widget test in the Final patch check's first run and the added test in its rerun
	const flakes = ["widget.test.ts", "added.test.ts"]
	let isAttemptSeen = false
	const { report } = await replayPatch("new-test", {
		toFlakyFile: (context) => {
			isAttemptSeen ||= context.attemptEnd !== undefined
			if (isAttemptSeen && context.attemptEnd === undefined) {
				return flakes.shift()
			}
		},
	})

	// check both runs failed and no Patch was exported
	assert.equal(flakes.length, 0)
	assert.deepEqual([report.verdict, report.patches.length], ["Can't fix", 0])
})

for (const adoption of ["simplify", "decline", "no-benefit"] as const) {
	test(`a ${adoption} feature preserves the accepted upgrade`, async () => {
		// preserve the accepted upgrade across adoption outcomes
		const { report } = await replayPatch("repair", { adoption })
		assert.equal(report.verdict, "Fixed")
		const match = report.featureMatches[0]
		assert.equal(report.patches.length, adoption === "simplify" ? 2 : 1, match?.disposition ?? "")

		// verify the feature patch starts at the tested upgrade tip
		if (adoption === "simplify") {
			assert.equal(report.patches[1]?.base, report.patches[0]?.testedTip)
			assert.equal(report.patches[1]?.prerequisite, report.patches[0]?.id)
			assert.match(
				report.patches[1]?.prompt ?? "",
				/keep your current branch if the required upgrade patch is already applied/,
			)
			assert.match(
				report.patches[1]?.prompt ?? "",
				/create a branch at the inspected commit and apply the required upgrade patch first/,
			)
			assert.equal(match?.disposition, "adopted")
		}
	})
}
test("feature adoption ranks all four categories and shares one cap across upgrades", async () => {
	// rank one upgrade from each feature category
	const { report } = await replayPatch("passes")
	const rankedUpgrades: { report: UpgradeReportV2 }[] = (
		["option", "workaround", "deprecated", "dependency"] as const
	).map((kind, index) => ({
		report: {
			...report,
			dependency: String(index),
			featureMatches: [
				{
					kind,
					feature: kind,
					replacement: index === 0 || index === 2 ? "direct" : "inferred",
					callSites: Array.from({ length: index + 1 }, (_, i) => ({ file: "file", line: i + 1 })),
					source: "source",
					location: { file: "file", line: 1 },
					disposition: "ranked",
				},
			],
		},
	}))

	// add a competing match before applying the shared limit
	const first = rankedUpgrades[0]?.report.featureMatches[0]
	assert.ok(first)
	rankedUpgrades[0]?.report.featureMatches.push({ ...first, feature: "later option" })
	assert.deepEqual(
		selectFeatureMatches(rankedUpgrades, 3).map((entry) => entry.match.kind),
		["deprecated", "option", "dependency"],
	)

	// verify that excluded matches retain their limit disposition
	assert.equal(selectFeatureMatches(rankedUpgrades, 0).length, 0)
	assert.equal(rankedUpgrades[1]?.report.featureMatches[0]?.disposition, "Feature match limit")
})

test("two targets of one dependency retain their own verdict, patch and charge", async () => {
	// replay a repaired target and add an untested version of the same dependency
	const { modelInspection, report, inspectionReport } = await replayPatch("repair")
	report.modelUsage = [...modelInspection.ledger.usage]
	const minor = { ...report, to: "1.1.0", verdict: "Untested" as const, patches: [], modelUsage: [] }
	modelInspection.upgrades.push(minor, report)

	// verify that charges and patches stay with their original targets
	const result = modelInspection.buildInspectionReport({ ...inspectionReport, upgrades: [report, minor] })
	assert.ok(result.upgrades[0]?.modelUsage.length)
	assert.equal(result.upgrades[1]?.modelUsage.length, 0)
	assert.deepEqual(
		result.upgrades.map((upgrade) => [upgrade.to, upgrade.verdict, upgrade.patches.length]),
		[
			["2.0.0", "Fixed", 1],
			["1.1.0", "Untested", 0],
		],
	)
})
