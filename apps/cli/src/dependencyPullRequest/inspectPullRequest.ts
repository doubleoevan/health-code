import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { InspectionError, type ModelRequestSandboxInspectionReport, toInspectionTimeInJob } from "health-code"
import { z } from "zod"
import { checkRepository, inspectionReportFilename } from "../checkRepository.ts"
import { isBranchName, openPullRequest } from "../openPullRequest.ts"
import { readGithubToken } from "../readEnvironmentSettings.ts"
import { UserError } from "../userError.ts"
import { createGithubClient, type GithubClient, readProperty } from "./githubClient.ts"
import {
	claimInspectionRecord,
	readInspectionRecord,
	readWeekSpend,
	writeInspectionRecord,
} from "./inspectionRecords.ts"
import {
	type InspectDecision,
	type PullRequestSettings,
	readDecision,
	readPullRequestSettings,
} from "./pullRequestSettings.ts"
import { setStatus, toOutputFolder, toRunUrl } from "./pullRequestWrites.ts"
import { limitReachedSchema } from "./toPullRequestComment.ts"

// the file that records how far the inspect step got
export const stateFilename = "dependency-pull-request.json"

// how far an inspection got: stopped before a claim, started, finished or failed, its cost limit, the base branch and
// branch of its repair and the job's limit that stopped it
export const inspectStateSchema = z.object({
	phase: z.enum(["blocked", "capped", "lost", "started", "inspected", "failed"]),
	startedAt: z.string().optional(),
	costLimitUsd: z.number().nonnegative().optional().catch(undefined),
	baseBranch: z.string().refine(isBranchName).optional().catch(undefined),
	repairBranch: z.string().refine(isBranchName).optional().catch(undefined),
	rejection: z.string().max(600).optional(),
	limitReached: limitReachedSchema.optional().catch(undefined),
})
export type InspectState = z.infer<typeof inspectStateSchema>

type InspectOptions = {
	environment: NodeJS.ProcessEnv
	signal: AbortSignal
	request?: typeof fetch

	// the check to run, how a tested patch becomes a pull request, how progress is printed and the time
	check?: typeof checkRepository
	openRepairPullRequest?: typeof openPullRequest
	log?: (line: string) => void
	now?: number
}

/**
 * Claims the inspection record, sets the pending status and runs the check for the upgrade the select step chose.
 */
export async function inspectPullRequest({
	environment,
	signal,
	request,
	check = checkRepository,
	openRepairPullRequest = openPullRequest,
	log = console.log,
	now = Date.now(),
}: InspectOptions): Promise<{ isComplete: boolean }> {
	const decision = readDecision(environment)
	if (decision.outcome !== "inspect") {
		return { isComplete: true }
	}

	// prepare the output folder
	const settings = readPullRequestSettings(environment)
	const output = toOutputFolder(environment)
	await mkdir(output, { recursive: true })
	const writeState = (state: InspectState): Promise<void> =>
		writeFile(join(output, stateFilename), `${JSON.stringify(state)}\n`)

	// stop before any claim when the account token is missing
	if (!environment.RUNTA_TOKEN?.trim()) {
		await writeState({ phase: "blocked" })
		throw new UserError(
			"RUNTA_TOKEN is empty. Add it as an Actions secret. When Dependabot opens the pull request, also add RUNTA_TOKEN as a Dependabot secret with the same name.",
		)
	}
	const token = readGithubToken(environment)
	const client = createGithubClient({ repository: environment.GITHUB_REPOSITORY ?? "", token, request, signal })

	// check the weekly cost cap again. another inspection may have ended after the select step
	const weekSpendUsd = await readWeekSpend(client, now)
	if (weekSpendUsd >= settings.weeklyCostCapUsd) {
		await writeState({ phase: "capped" })
		log("The weekly cost cap is reached. No inspection started.")
		return { isComplete: true }
	}

	// claim the dependency and version, or replace the inspection record when a person asked
	const { upgrade, baseCommit, headCommit, pullRequest, startPath } = decision
	const startedAt = new Date(now).toISOString()
	const runId = environment.GITHUB_RUN_ID
	const inspectionRecord = {
		dependency: upgrade.dependency,
		to: upgrade.to,
		pullRequest,
		startedAt,
		...(runId && { runId }),
	}
	if (startPath === "asked") {
		await writeInspectionRecord(client, { inspectionRecord, baseCommit })
	}

	// take over an unfinished inspection record this same workflow run left, so a rerun can end what it started
	const isClaimed = startPath === "asked" || (await claimInspectionRecord(client, { inspectionRecord, baseCommit }))
	const heldRecord = isClaimed ? undefined : await readInspectionRecord(client, inspectionRecord)
	const isOwnRerun = Boolean(runId) && heldRecord?.runId === runId && !heldRecord?.status

	// leave the inspection to the run that holds the inspection record
	if (!isClaimed && !isOwnRerun) {
		await writeState({ phase: "lost" })
		log(`Another run already inspects ${upgrade.dependency} ${upgrade.to}. No inspection started.`)
		return { isComplete: true }
	}

	// give the check the smaller of its cost limit and what the week has left in whole cents, and record it
	const costLimitUsd = Math.max(
		0,
		Math.floor(Math.min(settings.maxCostUsd, settings.weeklyCostCapUsd - weekSpendUsd) * 100) / 100,
	)
	const writeInspectState = (state: InspectState): Promise<void> => writeState({ ...state, costLimitUsd })

	// report the start on the pull request's head before any sandbox exists
	await writeInspectState({ phase: "started", startedAt })
	const pendingStatus = { state: "pending" as const, description: "The health inspector is trying this upgrade" }
	await setStatus(client, { commit: headCommit, status: pendingStatus, targetUrl: toRunUrl(environment) })
	const checkOptions = { check, openRepairPullRequest, environment, signal, request, log }
	const runOptions = { decision, settings, costLimitUsd, output, startedAt, writeState: writeInspectState, client }
	return runCheck({ ...runOptions, ...checkOptions })
}

type RunCheckOptions = Required<
	Pick<InspectOptions, "environment" | "signal" | "check" | "openRepairPullRequest" | "log">
> & {
	decision: InspectDecision
	settings: PullRequestSettings
	costLimitUsd: number
	output: string
	startedAt: string

	// how the outcome is saved and how GitHub and the registry are reached
	writeState: (state: InspectState) => Promise<void>
	client: GithubClient
	request?: typeof fetch
}

async function runCheck({
	decision,
	settings,
	costLimitUsd,
	output,
	startedAt,
	writeState,
	client,
	check,
	openRepairPullRequest,
	environment,
	signal,
	request,
	log,
}: RunCheckOptions): Promise<{ isComplete: boolean }> {
	// test the upgrade only on the automatic paths unless the caller asked for feature patches
	const { upgrade, baseCommit, startPath } = decision
	const isUpgradeOnly = startPath !== "asked" && !settings.hasFeaturePatches
	const repositoryUrl = `https://github.com/${environment.GITHUB_REPOSITORY}`
	const target = ["--dependency", upgrade.dependency, "--to", upgrade.to, "--revision", baseCommit]
	const flags = ["--output", output, ...(isUpgradeOnly ? ["--upgrade-only"] : [])]

	// stop the inspection before the job's own limit, and pass the job's time limit to the check
	const { timeoutMinutes } = settings
	const limitMs = Math.min(toInspectionTimeInJob(timeoutMinutes * 60_000), 2 ** 31 - 1)
	const timeLimit = AbortSignal.timeout(limitMs)
	const checkStartedAt = Date.now()
	try {
		const { isComplete } = await check([repositoryUrl, ...target, ...flags], {
			environment: {
				...environment,
				HEALTH_CODE_TIMEOUT_MINUTES: String(timeoutMinutes),
				HEALTH_CODE_MAX_COST_USD: costLimitUsd.toFixed(2),
			},
			signal: AbortSignal.any([signal, timeLimit]),
			request,
			log,
		})
		await writeState({ phase: "inspected", startedAt })

		// record the base branch the repair targets and the branch that holds it
		await openRepairPullRequests({
			output,
			openRepairPullRequest,
			readBaseBranch: () => readBaseBranch(client, decision.pullRequest),
			recordRepair: (repair) => writeState({ phase: "inspected", startedAt, ...repair }),
			log,
		})
		return { isComplete }
	} catch (error) {
		// keep the library's sentence for a version it rejected before any sandbox
		const isRejected = error instanceof InspectionError && error.code === "invalid-upgrade"
		const rejection = isRejected ? error.message.slice(0, 600) : undefined

		// name the job's time limit when it stopped the check
		const isJobTimeLimitReached = timeLimit.aborted && !signal.aborted
		const limitReached = isJobTimeLimitReached
			? { limit: "jobTime" as const, valueMs: timeoutMinutes * 60_000, ranMs: Date.now() - checkStartedAt }
			: undefined

		// record the failure unless the inspection already finished
		const state = await readFile(join(output, stateFilename), "utf8").catch(() => "")
		if (!state.includes('"inspected"')) {
			await writeState({
				phase: "failed",
				startedAt,
				...(rejection && { rejection }),
				...(limitReached && { limitReached }),
			})
		}
		throw error
	}
}

// open a pull request for each tested patch that changes more than the version. an upgrade that passes as is
// would only repeat the pull request it came from
async function openRepairPullRequests({
	output,
	openRepairPullRequest,
	readBaseBranch,
	recordRepair,
	log,
}: {
	output: string
	openRepairPullRequest: typeof openPullRequest
	readBaseBranch: () => Promise<string>
	recordRepair: (repair: Pick<InspectState, "baseBranch" | "repairBranch">) => Promise<void>
	log: (line: string) => void
}): Promise<void> {
	// read the report the check just wrote
	const text = await readFile(join(output, inspectionReportFilename), "utf8").catch(() => undefined)
	const report = text ? (JSON.parse(text) as ModelRequestSandboxInspectionReport) : undefined

	// open one pull request for each upgrade whose patch holds a repair, against the dependency pull request's base branch
	const repairs = (report?.upgrades ?? []).filter(
		(upgrade) => upgrade.patches.length && upgrade.verdict !== "Passes as is",
	)
	if (!repairs.length) {
		return
	}
	const baseBranch = await readBaseBranch()
	await recordRepair({ baseBranch })

	// record the branch each repair was pushed to, which can be an earlier release's branch name
	for (const upgrade of repairs) {
		const branch = await openRepairPullRequest({ upgrade, output, packageManager: report?.packageManager, baseBranch })
		await recordRepair({ baseBranch, repairBranch: branch })
		log(`Pull request ready from ${branch}`)
	}
}

// read the branch the dependency pull request merges into, and reject a name outside git's rules
async function readBaseBranch(client: GithubClient, pullRequest: number): Promise<string> {
	const answer = await client.get(`/pulls/${pullRequest}`)
	const baseBranch = readProperty(answer.body, "base", "ref")
	if (answer.status !== 200 || typeof baseBranch !== "string" || !isBranchName(baseBranch)) {
		throw new UserError(`GitHub gave no base branch for pull request #${pullRequest} that Health Code can target.`)
	}
	return baseBranch
}
