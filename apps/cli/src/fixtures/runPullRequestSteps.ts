import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type checkRepository, inspectionReportFilename } from "../checkRepository.ts"
import { createGithubClient } from "../dependencyPullRequest/githubClient.ts"
import { inspectPullRequest } from "../dependencyPullRequest/inspectPullRequest.ts"
import type { Decision } from "../dependencyPullRequest/pullRequestSettings.ts"
import { reportPullRequest } from "../dependencyPullRequest/reportPullRequest.ts"
import { toPatchBranch } from "../openPullRequest.ts"
import {
	baseCommit,
	createFakeRepositoryApi,
	type FakeRepositoryApi,
	fakeRepository,
	toHeadCommit,
} from "./fakeRepositoryApi.ts"
import { modelSettings } from "./inspectionSettings.ts"

// the time, the head and the decision the dependency pull request tests inspect
export const now = Date.parse("2026-11-27T12:00:00Z")
export const headCommit = toHeadCommit(7)
export const upgrade = { dependency: "widget", from: "1.2.0", to: "2.0.0" }
export const selectedPullRequest = { pullRequest: 7, headCommit, baseCommit, upgrade }
export const inspectDecision = {
	outcome: "inspect" as const,
	startPath: "red" as const,
	...selectedPullRequest,
	movedWith: [],
}
export type Check = typeof checkRepository

/**
 * Builds a saved Inspection Report with one upgrade, with the given fields over a Fixed upgrade that passed.
 */
export function toSavedReport(upgradeFields: object = {}): object {
	const passedCheck = { status: "passed" }
	const savedUpgrade = {
		dependency: "widget",
		to: "2.0.0",
		verdict: "Fixed",
		install: passedCheck,
		typecheck: passedCheck,
		tests: passedCheck,
	}
	const runtimeUsage = { modelCostUsd: 1.5, runtimes: [{ upperBoundUsd: 0.25 }, { upperBoundUsd: 0.05 }] }
	return { runtimeUsage, upgrades: [{ ...savedUpgrade, patches: [{}], newDependencies: [], ...upgradeFields }] }
}

type PullRequestStepsResult = {
	api: FakeRepositoryApi
	environment: NodeJS.ProcessEnv
	output: string

	// the arguments of each check and the upgrade of each pull request the inspect step opened
	checkArguments: string[][]
	openedPullRequests: string[]
}

/**
 * Runs the inspect step and the report step for one decision in a temporary output folder.
 */
export async function runPullRequestSteps(
	decision: Decision,
	{
		api = createFakeRepositoryApi({ 7: { to: "2.0.0" } }),
		settings = {},
		check,
	}: { api?: FakeRepositoryApi; settings?: Record<string, string>; check?: Check | "skip" } = {},
): Promise<PullRequestStepsResult> {
	const output = await mkdtemp(join(tmpdir(), "health-code-report-"))
	const environment = {
		...modelSettings,
		RUNTA_TOKEN: "runta-token",
		GITHUB_REPOSITORY: fakeRepository,
		GITHUB_SERVER_URL: "https://github.com",
		GITHUB_RUN_ID: "42",
		HEALTH_CODE_OUTPUT: output,
		HEALTH_CODE_DECISION: JSON.stringify(decision),
		...settings,
	}

	// write a saved report in place of a real check unless the test supplies one
	const checkArguments: string[][] = []
	const defaultCheck: Check = async (args) => {
		checkArguments.push(args)
		await writeFile(join(output, inspectionReportFilename), JSON.stringify(toSavedReport()))
		return { isComplete: true }
	}

	// record each pull request the inspect step opens in place of running git and gh
	const openedPullRequests: string[] = []
	const openRepairPullRequest = async ({
		upgrade,
		baseBranch,
	}: {
		upgrade: { dependency: string; to: string }
		baseBranch?: string
	}): Promise<string> => {
		openedPullRequests.push(`${upgrade.dependency} ${upgrade.to} into ${baseBranch}`)

		// answer with the branch name without the base when the test left an open pull request on it
		const branchWithoutBase = toPatchBranch(upgrade)
		return api.repairPullRequests.has(branchWithoutBase) ? branchWithoutBase : toPatchBranch(upgrade, baseBranch)
	}

	// run the inspect step unless the test skips it
	const signal = new AbortController().signal
	if (check !== "skip") {
		const inspection = inspectPullRequest({
			environment,
			signal,
			request: api.request,
			check: check ?? defaultCheck,
			openRepairPullRequest,
			now,
			log: () => undefined,
		})
		await inspection.catch(() => undefined)
	}
	await reportPullRequest({ environment, request: api.request, now })
	return { api, environment, output, checkArguments, openedPullRequests }
}

/**
 * Reads the bodies of the comments on pull request 7.
 */
export function readComments(api: FakeRepositoryApi): string[] {
	return (api.comments.get(7) ?? []).map((comment) => comment.body)
}

/**
 * Reads the statuses on pull request 7's head as state and description.
 */
export function readStatuses(api: FakeRepositoryApi): string[] {
	return (api.statuses.get(headCommit) ?? []).map((status) => `${status.state}: ${status.description}`)
}

/**
 * Creates a GitHub client for the fake repository.
 */
export function createFakeGithubClient(api: FakeRepositoryApi): ReturnType<typeof createGithubClient> {
	return createGithubClient({ repository: fakeRepository, request: api.request })
}
