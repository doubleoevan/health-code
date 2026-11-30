import assert from "node:assert/strict"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { createFakeSandboxProvider } from "health-code"
import { checkRepository } from "../checkRepository.ts"
import { baseCommit, createFakeRepositoryApi, fakeRepository } from "../fixtures/fakeRepositoryApi.ts"
import { inspectionFixtureUrl } from "../fixtures/inspectionSettings.ts"
import { modelRequestSandboxFixture } from "../fixtures/modelRequestSandboxInspection.ts"
import { createPublicProject } from "../fixtures/publicProject.ts"
import {
	type Check,
	createFakeGithubClient,
	headCommit,
	inspectDecision,
	now,
	readComments,
	readStatuses,
	runPullRequestSteps,
	selectedPullRequest,
	toSavedReport,
} from "../fixtures/runPullRequestSteps.ts"
import { readInspectionRecord, readWeekSpend } from "./inspectionRecords.ts"
import { replaceComment } from "./pullRequestWrites.ts"
import { commentMarker, limitReachedSchema, toWorkflowLimitReachedText } from "./toPullRequestComment.ts"

test("an inspection ends with one status, one comment, one inspection record and its cost in the week", async () => {
	const { api, output, checkArguments } = await runPullRequestSteps(inspectDecision)
	try {
		// test the upgrade only at the base commit and open the pull request
		const repositoryUrl = `https://github.com/${fakeRepository}`
		const target = ["--dependency", "widget", "--to", "2.0.0", "--revision", baseCommit]
		assert.deepEqual(checkArguments, [[repositoryUrl, ...target, "--output", output, "--upgrade-only"]])
		assert.deepEqual(readStatuses(api), [
			"failure: Verdict: Fixed. No pull request holds the fix",
			"pending: The health inspector is trying this upgrade",
		])

		// build the comment from fixed copy and the report's values
		const runUrl = `https://github.com/${fakeRepository}/actions/runs/42`
		assert.deepEqual(readComments(api), [
			[
				commentMarker,
				"[Health Code](https://runhealthcode.dev) tried `widget` 2.0.0 at `bbbbbbb` in a [Runta](https://runta.com) sandbox.",
				"",
				"- Verdict: Fixed",
				"- Install: passed",
				"- Typecheck: passed",
				"- Tests: passed",
				"- Tested patch: saved in the Inspection Report. Its pull request could not be opened. Turn on **Allow GitHub Actions to create and approve pull requests** under Settings, Actions, General.",
				"- Cost: $1.50 model and $0.30 sandbox",
				`- [Inspection Report](${runUrl})`,
			].join("\n"),
		])

		// record the result and the cost
		const inspectionRecord = await readInspectionRecord(createFakeGithubClient(api), {
			dependency: "widget",
			to: "2.0.0",
		})
		assert.deepEqual(inspectionRecord?.status, {
			state: "failure",
			description: "Verdict: Fixed. No pull request holds the fix",
		})
		assert.equal(await readWeekSpend(createFakeGithubClient(api), now), 1.8)
	} finally {
		await rm(output, { recursive: true, force: true })
	}
})

test("each result gives the commit status in the CI guide's table", async () => {
	const runUrl = `https://github.com/${fakeRepository}/actions/runs/42`
	const fixUrl = `https://github.com/${fakeRepository}/pull/12`
	const rows: [object | undefined, boolean, string[]][] = [
		[{ verdict: "Passes as is" }, true, ["success", "Verdict: Passes as is", runUrl]],
		[{ verdict: "Fixed" }, true, ["failure", "Verdict: Fixed. The fix is in #12", fixUrl]],
		[
			{ verdict: "Fixed with test changes" },
			true,
			["failure", "Verdict: Fixed with test changes. The fix is in #12", fixUrl],
		],
		[{ verdict: "Fixed" }, false, ["failure", "Verdict: Fixed. No pull request holds the fix", runUrl]],
		[{ verdict: "Can't fix", patches: [] }, false, ["failure", "Verdict: Can't fix", runUrl]],
		[{ verdict: "Untested", patches: [] }, false, ["error", "Verdict: Untested", runUrl]],
		[undefined, false, ["error", "The inspection did not finish", runUrl]],
	]
	for (const [result, hasRepairPullRequest, expected] of rows) {
		// save the result, and the pull request the inspect step opened when there is one
		const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
		if (hasRepairPullRequest) {
			api.repairPullRequests.set("health-code/main/widget-2.0.0", 12)
		}

		// write the row's report, or an empty one for an inspection that did not finish
		const check: Check = async (args) => {
			const output = args[args.indexOf("--output") + 1] ?? ""
			const report = result ? toSavedReport(result) : { upgrades: [] }
			await writeFile(join(output, "inspection-report.json"), JSON.stringify(report))
			return { isComplete: Boolean(result) }
		}

		// read the newest status on the inspected head
		const { output } = await runPullRequestSteps(inspectDecision, { api, check })
		await rm(output, { recursive: true, force: true })
		const status = api.statuses.get(headCommit)?.[0]
		assert.deepEqual([status?.state, status?.description, status?.target_url], expected)
	}
})

test("the comment links the repair pull request for the dependency pull request's base and the saved report's artifact", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0", baseRef: "release/1.x" } })
	api.repairPullRequests.set("health-code/main/widget-2.0.0", 11)
	api.repairPullRequests.set("health-code/release/1.x/widget-2.0.0", 12)
	const artifactUrl = `https://github.com/${fakeRepository}/actions/runs/42/artifacts/9`
	const { output } = await runPullRequestSteps(inspectDecision, {
		api,
		settings: { HEALTH_CODE_ARTIFACT_URL: artifactUrl },
	})
	await rm(output, { recursive: true, force: true })

	// find both links in the one comment, with the repair of the same upgrade on main left alone
	const [comment = ""] = readComments(api)
	assert.ok(comment.includes(`- Tested patch: https://github.com/${fakeRepository}/pull/12`), comment)
	assert.ok(comment.includes(`- [Inspection Report](${artifactUrl})`))
})

test("the status and the comment link a repair updated on the branch name without the base", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	api.repairPullRequests.set("health-code/widget-2.0.0", 9)
	const { output } = await runPullRequestSteps(inspectDecision, { api })
	await rm(output, { recursive: true, force: true })

	// link the pull request the inspect step updated, not a new one on the base's own branch
	const fixUrl = `https://github.com/${fakeRepository}/pull/9`
	const status = api.statuses.get(headCommit)?.[0]
	assert.deepEqual([status?.description, status?.target_url], ["Verdict: Fixed. The fix is in #9", fixUrl])
	const [comment = ""] = readComments(api)
	assert.ok(comment.includes(`- Tested patch: ${fixUrl}`), comment)
})

test("a verdict without a patch gives a fixed sentence and its status", async () => {
	const check = (result: object): Check => {
		return async (args) => {
			const output = args[args.indexOf("--output") + 1] ?? ""
			await writeFile(join(output, "inspection-report.json"), JSON.stringify(toSavedReport(result)))
			return { isComplete: true }
		}
	}

	// check that a repair that failed leaves a red status and none of the report's free text
	const cantFix = await runPullRequestSteps(inspectDecision, {
		check: check({ verdict: "Can't fix", patches: [], reason: "model text" }),
	})
	await rm(cantFix.output, { recursive: true, force: true })
	assert.equal(readStatuses(cantFix.api)[0], "failure: Verdict: Can't fix")
	assert.ok(readComments(cantFix.api)[0]?.includes("- No tested patch: the repair did not pass the checks."))
	assert.equal(readComments(cantFix.api)[0]?.includes("model text"), false)

	// check that an untested upgrade names the first check that did not pass
	const untestedResult = { verdict: "Untested", patches: [], install: { status: "untested", reason: "command output" } }
	const untested = await runPullRequestSteps(inspectDecision, { check: check(untestedResult) })
	await rm(untested.output, { recursive: true, force: true })
	assert.equal(readStatuses(untested.api)[0], "error: Verdict: Untested")
	assert.ok(readComments(untested.api)[0]?.includes("- No tested patch: the install check did not pass."))
	assert.equal(readComments(untested.api)[0]?.includes("command output"), false)
})

test("the comment names each package only one side moves", async () => {
	const check: Check = async (args) => {
		const output = args[args.indexOf("--output") + 1] ?? ""
		const newDependencies = [{ name: "vite" }, { name: "$(untrusted)" }]
		await writeFile(join(output, "inspection-report.json"), JSON.stringify(toSavedReport({ newDependencies })))
		return { isComplete: true }
	}

	// let the dependency pull request move a package the patch leaves
	const movedWith = [{ dependency: "widget-dom", from: "1.2.0", to: "2.0.0" }]
	const { api, output } = await runPullRequestSteps({ ...inspectDecision, movedWith }, { check })
	await rm(output, { recursive: true, force: true })
	const [comment = ""] = readComments(api)
	assert.ok(
		comment.endsWith(
			"\n\nThe patch also moves `vite`, which this pull request does not.\nThis pull request also moves `widget-dom`, which the patch does not.",
		),
	)
	assert.equal(comment.includes("untrusted"), false)
})

test("a second inspection replaces the comment and the inspection record, and removes the label", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const first = await runPullRequestSteps(inspectDecision, { api })
	const second = await runPullRequestSteps({ ...inspectDecision, startPath: "asked" }, { api })
	await rm(first.output, { recursive: true, force: true })
	await rm(second.output, { recursive: true, force: true })

	// count one comment, one removed label and the cost of both inspections
	assert.equal(readComments(api).length, 1)
	assert.deepEqual(api.removedLabels, ["health-code"])
	assert.equal(await readWeekSpend(createFakeGithubClient(api), now), 3.6)
})

test("a head the pull request moved to during the inspection gets the status too", async () => {
	const oldHead = "9".repeat(40)
	const { api, output } = await runPullRequestSteps({ ...inspectDecision, headCommit: oldHead })
	await rm(output, { recursive: true, force: true })
	assert.equal(api.statuses.get(oldHead)?.[0]?.description, "Verdict: Fixed. No pull request holds the fix")
	assert.equal(readStatuses(api)[0], "failure: Verdict: Fixed. No pull request holds the fix")

	// check that a new head that holds another version keeps no status of the old one
	const movedApi = createFakeRepositoryApi({ 7: { to: "3.0.0" } })
	const moved = await runPullRequestSteps({ ...inspectDecision, headCommit: oldHead }, { api: movedApi })
	await rm(moved.output, { recursive: true, force: true })
	assert.equal(movedApi.statuses.get(oldHead)?.[0]?.description, "Verdict: Fixed. No pull request holds the fix")
	assert.deepEqual(readStatuses(movedApi), [])
})

test("a recorded result is copied to a new head, and a person who asked gets the reason", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	api.repairPullRequests.set("health-code/main/widget-2.0.0", 12)
	const first = await runPullRequestSteps(inspectDecision, { api })
	const newHead = "9".repeat(40)
	const copy = {
		outcome: "report" as const,
		note: "status-copy" as const,
		startPath: "major" as const,
		...selectedPullRequest,
	}
	const copied = await runPullRequestSteps({ ...copy, headCommit: newHead }, { api, check: "skip" })
	assert.deepEqual(
		api.statuses.get(newHead)?.map((status) => [status.state, status.description, status.target_url]),
		[["failure", "Verdict: Fixed. The fix is in #12", `https://github.com/${fakeRepository}/pull/12`]],
	)
	assert.equal(readComments(api).length, 1)

	// check that a grouped pull request with the label gets one comment and loses the label
	const groupedApi = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const grouped = { outcome: "report" as const, note: "grouped" as const, startPath: "asked" as const, pullRequest: 7 }
	const answered = await runPullRequestSteps(grouped, { api: groupedApi, check: "skip" })
	assert.match(
		readComments(groupedApi)[0] ?? "",
		/tries one upgrade at a time\. The pull request moves several unrelated packages\./,
	)
	assert.deepEqual([groupedApi.removedLabels, groupedApi.statuses.size], [["health-code"], 0])
	for (const { output } of [first, copied, answered]) {
		await rm(output, { recursive: true, force: true })
	}
})

test("the real check runs for the decision with the fake sandbox provider and a stub gh", async () => {
	const { provider, restore } = await modelRequestSandboxFixture({
		makeProvider: createFakeSandboxProvider,
		selectedUpgrade: { to: "1.3.0" },
	})
	const publicProject = await createPublicProject()
	const { commit } = JSON.parse(await readFile(inspectionFixtureUrl, "utf8")) as { commit: string }
	const commands: string[] = []
	const check: Check = (args, options) =>
		checkRepository(args, {
			...options,
			sandboxProvider: provider,
			request: publicProject.request,
			run: async (file, commandArguments) => {
				commands.push(
					`${file} ${commandArguments.find((argument) => /^(switch|am|push|checkout|api|pr)$/.test(argument))}`,
				)
				return ""
			},
		})
	try {
		// inspect the recorded upgrade at the recorded commit on the red path
		const recordedUpgrade = { dependency: "widget", from: "1.2.0", to: "1.3.0" }
		const decision = { ...inspectDecision, baseCommit: commit, upgrade: recordedUpgrade }
		const { api, output, openedPullRequests } = await runPullRequestSteps(decision, { check })
		await rm(output, { recursive: true, force: true })

		// check that no pull request opens for an upgrade that passes as is
		assert.deepEqual([commands, openedPullRequests], [[], []])
		assert.equal(readStatuses(api)[0], "success: Verdict: Passes as is")
		assert.ok(readComments(api)[0]?.includes("- Tested patch: none needed. The upgrade passed as is."))
		assert.match(
			readComments(api)[0] ?? "",
			/tried `widget` 1\.3\.0 at `[0-9a-f]{7}`[\s\S]*- Cost: \$\d+\.\d\d model and \$\d+\.\d\d sandbox/,
		)
	} finally {
		restore()
	}
})

test("two reports behind 100 other comments leave one Health Code comment", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const others = Array.from({ length: 100 }, (_, index) => ({
		id: 5000 + index,
		body: "LGTM",
		user: { login: "someone" },
	}))
	api.comments.set(7, others)
	for (const body of [`${commentMarker} first`, `${commentMarker} second`]) {
		await replaceComment(createFakeGithubClient(api), { pullRequest: 7, body })
	}
	assert.deepEqual(
		readComments(api).filter((body) => body.startsWith(commentMarker)),
		[`${commentMarker} second`],
	)
})

test("a report behind 1,001 other comments posts its own comment instead of failing", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const others = Array.from({ length: 1001 }, (_, index) => ({
		id: 5000 + index,
		body: "LGTM",
		user: { login: "someone" },
	}))
	api.comments.set(7, others)
	await replaceComment(createFakeGithubClient(api), { pullRequest: 7, body: `${commentMarker} first` })
	assert.deepEqual(
		readComments(api).filter((body) => body.startsWith(commentMarker)),
		[`${commentMarker} first`],
	)
})

test("a saved turn limit keeps its count in the sentence", () => {
	const reached = limitReachedSchema.parse({ limit: "repairTurns", valueCount: 40, ranMs: 60_000 })
	assert.equal(toWorkflowLimitReachedText(reached), "The repair attempt ran 1 minute and reached its 40-turn limit.")
})
