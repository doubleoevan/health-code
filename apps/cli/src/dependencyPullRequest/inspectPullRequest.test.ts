import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { InspectionError } from "health-code"
import { checkRepository } from "../checkRepository.ts"
import { baseCommit, createFakeRepositoryApi, fakeRepository } from "../fixtures/fakeRepositoryApi.ts"
import {
	type Check,
	createFakeGithubClient,
	inspectDecision,
	now,
	readComments,
	readStatuses,
	runPullRequestSteps,
	selectedPullRequest,
	toSavedReport,
	upgrade,
} from "../fixtures/runPullRequestSteps.ts"
import { UserError } from "../userError.ts"
import { addWeekSpend, claimInspectionRecord, readInspectionRecord, readWeekSpend } from "./inspectionRecords.ts"
import { inspectPullRequest, stateFilename } from "./inspectPullRequest.ts"
import type { Decision } from "./pullRequestSettings.ts"
import { reportPullRequest } from "./reportPullRequest.ts"

test("a repair opens a pull request, and an upgrade without a patch opens none", async () => {
	const repaired = await runPullRequestSteps(inspectDecision)
	assert.deepEqual(repaired.openedPullRequests, ["widget 2.0.0 into main"])

	// save a report whose upgrade has no patch
	const check: Check = async (args) => {
		const output = args[args.indexOf("--output") + 1] ?? ""
		const report = toSavedReport({ verdict: "Can't fix", patches: [] })
		await writeFile(join(output, "inspection-report.json"), JSON.stringify(report))
		return { isComplete: true }
	}

	// check that nothing opens for it
	const unrepaired = await runPullRequestSteps(inspectDecision, { check })
	assert.deepEqual(unrepaired.openedPullRequests, [])
	for (const { output } of [repaired, unrepaired]) {
		await rm(output, { recursive: true, force: true })
	}
})

test("a repair of a pull request against a release branch targets that branch", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0", baseRef: "release/1.x" } })
	const { openedPullRequests, output } = await runPullRequestSteps(inspectDecision, { api })
	assert.deepEqual(openedPullRequests, ["widget 2.0.0 into release/1.x"])
	await rm(output, { recursive: true, force: true })
})

test("each path picks its flags", async () => {
	const readFlags = async (decision: Decision, settings?: Record<string, string>): Promise<string[]> => {
		const { output, checkArguments } = await runPullRequestSteps(decision, { settings })
		await rm(output, { recursive: true, force: true })
		return (checkArguments[0] ?? []).slice(9)
	}

	// check that only a person's label and the feature patch setting drop the upgrade-only flag
	assert.deepEqual(await readFlags({ ...inspectDecision, startPath: "major" }), ["--upgrade-only"])
	assert.deepEqual(await readFlags({ ...inspectDecision, startPath: "asked" }), [])
	assert.deepEqual(await readFlags(inspectDecision, { HEALTH_CODE_FEATURE_PATCHES: "true" }), [])
})

test("a rerun of the same workflow run takes over the inspection record it left unfinished", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const inspectionRecord = {
		dependency: "widget",
		to: "2.0.0",
		pullRequest: 7,
		startedAt: "2026-11-27T10:00:00Z",
		runId: "42",
	}
	await claimInspectionRecord(createFakeGithubClient(api), { inspectionRecord, baseCommit })

	// run both steps again under the same run id
	const { output, checkArguments } = await runPullRequestSteps(inspectDecision, { api })
	await rm(output, { recursive: true, force: true })
	assert.equal(checkArguments.length, 1)
	assert.equal(readStatuses(api)[0], "failure: Verdict: Fixed. No pull request holds the fix")
})

test("a run that loses the claim inspects nothing and writes nothing", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const inspectionRecord = { dependency: "widget", to: "2.0.0", pullRequest: 8, startedAt: "2026-11-27T10:00:00Z" }
	await claimInspectionRecord(createFakeGithubClient(api), { inspectionRecord, baseCommit })

	// run both steps for the version another run holds
	const { output, checkArguments } = await runPullRequestSteps(inspectDecision, { api })
	await rm(output, { recursive: true, force: true })
	assert.deepEqual([checkArguments, readStatuses(api), readComments(api)], [[], [], []])
	assert.equal((await readInspectionRecord(createFakeGithubClient(api), inspectionRecord))?.pullRequest, 8)
})

test("an inspection that fails or is rejected ends the status and says so", async () => {
	const failing: Check = async () => {
		throw new InspectionError("deadline", "The inspection ran out of time.")
	}
	const failed = await runPullRequestSteps(inspectDecision, { check: failing })
	await rm(failed.output, { recursive: true, force: true })
	assert.equal(readStatuses(failed.api)[0], "error: The inspection did not finish")
	assert.match(
		readComments(failed.api)[0] ?? "",
		/did not finish its inspection of `widget` 2\.0\.0\. See the \[workflow run\]/,
	)
	assert.equal(await readWeekSpend(createFakeGithubClient(failed.api), now), 60)

	// check that a version the registry rule rejects starts no sandbox and costs nothing
	const api = createFakeRepositoryApi({ 7: { to: "9.9.9" } })
	const rejectedUpgrade = { ...upgrade, to: "9.9.9" }
	const rejected = await runPullRequestSteps(
		{ ...inspectDecision, upgrade: rejectedUpgrade },
		{ api, check: checkRepository },
	)
	await rm(rejected.output, { recursive: true, force: true })
	assert.equal(readStatuses(api)[0], "error: The version was rejected before any sandbox started")
	assert.match(
		readComments(api)[0] ?? "",
		/started no sandbox for this upgrade\.\n\n```text\nwidget 9\.9\.9 is not published/,
	)
	assert.equal(await readWeekSpend(createFakeGithubClient(api), now), 0)
})

test("a thrown inspection counts the spend its file measured, and the cost limit only without one", async () => {
	// record $3 of settled model usage, $2 held for a call in flight and $0.40 of sandbox time, then fail
	const measured: Check = async (_args, { environment }) => {
		const usage = { modelCostUsd: 3, modelReservedUsd: 2, runtimes: [{ upperBoundUsd: 0.4 }], usageAsOf: "" }
		await writeFile(join(String(environment.HEALTH_CODE_OUTPUT), "inspection-spend.json"), JSON.stringify(usage))
		throw new InspectionError("cancelled", "The request was stopped.")
	}
	const withFile = await runPullRequestSteps(inspectDecision, { check: measured })
	await rm(withFile.output, { recursive: true, force: true })
	assert.equal(await readWeekSpend(createFakeGithubClient(withFile.api), now), 5.4)

	// count the configured cost limit when the check left no spend file
	const unmeasured: Check = async () => {
		throw new InspectionError("cancelled", "The request was stopped.")
	}
	const withoutFile = await runPullRequestSteps(inspectDecision, {
		check: unmeasured,
		settings: { HEALTH_CODE_MAX_COST_USD: "20" },
	})
	await rm(withoutFile.output, { recursive: true, force: true })
	assert.equal(await readWeekSpend(createFakeGithubClient(withoutFile.api), now), 20)
})

test("an inspection stopped at the job's time limit names the limit, its value and its setting", async () => {
	// wait until the step's own time limit aborts the check
	let isAborted = false
	const waiting: Check = (_args, { signal }) =>
		new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => {
				isAborted = true
				reject(new InspectionError("cancelled", "The request was stopped."))
			})
		})

	// give the job a limit of 1.2 seconds, so the inspection stops after half of it
	const { api, output } = await runPullRequestSteps(inspectDecision, {
		check: waiting,
		settings: { HEALTH_CODE_TIMEOUT_MINUTES: "0.02" },
	})
	await rm(output, { recursive: true, force: true })
	assert.equal(isAborted, true)

	// check that the status and the comment name the limit and the setting that raises it
	const sentence =
		"The job ran 1 second and reached its 1-second limit. Raise the timeout-minutes input to give it more."
	assert.equal(readStatuses(api)[0], `error: ${sentence}`)
	assert.ok(readComments(api)[0]?.includes(`stopped its inspection of \`widget\` 2.0.0. ${sentence}`))
})

test("an Inspection or a check that reached its limit names the limit in the status and the comment", async () => {
	// end the Inspection at its own limit before any upgrade result
	const inspectionLimit = { limit: "inspectionTime", valueMs: 4 * 3_600_000, ranMs: 4 * 3_600_000 }
	const stopped: Check = async (args) => {
		const output = args[args.indexOf("--output") + 1] ?? ""
		await writeFile(
			join(output, "inspection-report.json"),
			JSON.stringify({ upgrades: [], limitReached: inspectionLimit }),
		)
		return { isComplete: false }
	}
	const inspection = await runPullRequestSteps(inspectDecision, { check: stopped })
	const inspectionSentence =
		"The inspection ran 4 hours and reached its 4-hour limit. Raise the max-minutes input to give it more."
	assert.equal(readStatuses(inspection.api)[0], `error: ${inspectionSentence}`)
	assert.ok(readComments(inspection.api)[0]?.includes(inspectionSentence))

	// leave the upgrade untested at its tests limit
	const testsLimit = { limit: "tests", valueMs: 3_600_000, ranMs: 3_600_000 }
	const untested = { verdict: "Untested", patches: [], tests: { status: "untested", limitReached: testsLimit } }
	const timedOut: Check = async (args) => {
		const output = args[args.indexOf("--output") + 1] ?? ""
		await writeFile(join(output, "inspection-report.json"), JSON.stringify(toSavedReport(untested)))
		return { isComplete: true }
	}

	// check that the status and the comment name the tests limit
	const check = await runPullRequestSteps(inspectDecision, { check: timedOut })
	const testsSentence =
		"The tests ran 1 hour and reached their 1-hour limit. Raise the tests-minutes input to give them more."
	assert.equal(readStatuses(check.api)[0], `error: ${testsSentence}`)
	assert.ok(readComments(check.api)[0]?.includes(`- No tested patch. ${testsSentence}`))

	// remove the output folders
	for (const { output } of [inspection, check]) {
		await rm(output, { recursive: true, force: true })
	}
})

test("a missing account token stops before the claim and names the Dependabot secret", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const output = await mkdtemp(join(tmpdir(), "health-code-report-"))
	const environment = {
		GITHUB_REPOSITORY: fakeRepository,
		HEALTH_CODE_OUTPUT: output,
		HEALTH_CODE_DECISION: JSON.stringify(inspectDecision),
	}
	try {
		const signal = new AbortController().signal
		await assert.rejects(
			inspectPullRequest({ environment, signal, request: api.request, now }),
			(error) => error instanceof UserError && /also add RUNTA_TOKEN as a Dependabot secret/.test(error.message),
		)
		assert.equal(JSON.parse(await readFile(join(output, stateFilename), "utf8")).phase, "blocked")

		// check that the report step ends the status and leaves the inspection record unclaimed
		await reportPullRequest({ environment, request: api.request, now })
		assert.deepEqual(readStatuses(api), ["error: The inspection could not start. See the workflow run"])
		assert.equal(
			await readInspectionRecord(createFakeGithubClient(api), { dependency: "widget", to: "2.0.0" }),
			undefined,
		)
	} finally {
		await rm(output, { recursive: true, force: true })
	}
})

test("the cap gets the status and one comment, or the status only", async () => {
	const capDecision = {
		outcome: "report" as const,
		note: "cap" as const,
		startPath: "major" as const,
		...selectedPullRequest,
	}
	const commented = await runPullRequestSteps(capDecision, { check: "skip" })
	await runPullRequestSteps(capDecision, { api: commented.api, check: "skip" })
	assert.deepEqual(readStatuses(commented.api)[0], "error: Not inspected: the weekly cost cap of $150.00 is reached")
	assert.equal(readComments(commented.api).length, 1)
	assert.match(readComments(commented.api)[0] ?? "", /The weekly cost cap of \$150\.00 is reached/)

	// check that the status setting leaves the pull request without a comment
	const quiet = await runPullRequestSteps(capDecision, { check: "skip", settings: { HEALTH_CODE_AT_CAP: "status" } })
	assert.deepEqual([readStatuses(quiet.api).length, readComments(quiet.api)], [1, []])

	// check that a cap reached between the two steps is answered the same way and claims no inspection record
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	await addWeekSpend(createFakeGithubClient(api), { usd: 151, baseCommit, now })
	const late = await runPullRequestSteps(inspectDecision, { api })
	assert.deepEqual([late.checkArguments, readStatuses(api).length, readComments(api).length], [[], 1, 1])
	assert.equal(
		await readInspectionRecord(createFakeGithubClient(api), { dependency: "widget", to: "2.0.0" }),
		undefined,
	)

	// remove the output folders
	for (const { output } of [commented, quiet, late]) {
		await rm(output, { recursive: true, force: true })
	}
})

test("an inspection's cost limit is the smaller of its own and what the weekly cost cap has left, and is charged unmeasured", async () => {
	// leave $9.50 of the $150 cap, then $100 of it
	for (const [weekSpendUsd, maxCostUsd] of [
		[140.5, "9.50"],
		[50, "60.00"],
	] as const) {
		const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
		await addWeekSpend(createFakeGithubClient(api), { usd: weekSpendUsd, baseCommit, now })

		// read the cost limit the check receives, then fail without measuring any spend
		const costLimits: (string | undefined)[] = []
		const check: Check = async (_args, { environment }) => {
			costLimits.push(environment.HEALTH_CODE_MAX_COST_USD)
			throw new InspectionError("cancelled", "The request was stopped.")
		}
		const { output } = await runPullRequestSteps(inspectDecision, { api, check })
		await rm(output, { recursive: true, force: true })
		assert.deepEqual(costLimits, [maxCostUsd])

		// charge the week the limit the run had, never more than the cap left
		assert.equal(await readWeekSpend(createFakeGithubClient(api), now), weekSpendUsd + Number(maxCostUsd))
	}
})
