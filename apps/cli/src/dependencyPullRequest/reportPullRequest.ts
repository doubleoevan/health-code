import { isPackageName, type PullRequestTarget, readPullRequestTarget, toUsageCosts } from "health-code"
import { toPatchBranch } from "../openPullRequest.ts"
import { readGithubToken } from "../readEnvironmentSettings.ts"
import { createGithubClient, type GithubClient, readProperty } from "./githubClient.ts"
import {
	addWeekSpend,
	type InspectionOutcome,
	readInspectionRecord,
	writeInspectionRecord,
} from "./inspectionRecords.ts"
import type { InspectState } from "./inspectPullRequest.ts"
import {
	type InspectDecision,
	type PullRequestSettings,
	type ReportDecision,
	readDecision,
	readPullRequestSettings,
} from "./pullRequestSettings.ts"
import { removeLabel, replaceComment, setStatus, toOutputFolder, toRunUrl } from "./pullRequestWrites.ts"
import {
	readReport,
	readSpend,
	readState,
	type SavedReport,
	type SavedUpgrade,
	type SavedUsage,
} from "./readSavedInspection.ts"
import {
	type InspectedUpgrade,
	type NotInspected,
	toInspectedComment,
	toNotInspectedComment,
	toUsd,
	toWorkflowLimitReachedText,
	type Verdict,
} from "./toPullRequestComment.ts"

type ReportOptions = { environment: NodeJS.ProcessEnv; request?: typeof fetch; signal?: AbortSignal; now?: number }

// what every write of one report needs
type ReportContext = {
	client: GithubClient
	settings: PullRequestSettings
	environment: NodeJS.ProcessEnv
	now: number

	// read the upgrade the pull request holds at its current head
	readTarget: () => Promise<PullRequestTarget>
}

const commitStateByVerdict: Record<Verdict, InspectionOutcome["state"]> = {
	"Passes as is": "success",
	Fixed: "failure",
	"Fixed with test changes": "failure",
	"Can't fix": "failure",
	Untested: "error",
}

/**
 * Ends the select step's decision on the pull request: the status, the comment, the inspection record and the week's spend.
 */
export async function reportPullRequest({
	environment,
	request,
	signal,
	now = Date.now(),
}: ReportOptions): Promise<void> {
	const decision = readDecision(environment)
	if (decision.outcome === "none") {
		return
	}

	// reach the repository with the workflow's token
	const token = readGithubToken(environment)
	const client = createGithubClient({ repository: environment.GITHUB_REPOSITORY ?? "", token, request, signal })
	const settings = readPullRequestSettings(environment)
	const context = { client, settings, environment, now, readTarget: () => readTarget(decision.pullRequest) }
	const readTarget = (pullRequest: number): Promise<PullRequestTarget> =>
		readPullRequestTarget({
			repositoryUrl: `https://github.com/${client.repository}`,
			pullRequest,
			githubToken: token,
			request,
			signal,
		})
	try {
		await (decision.outcome === "report"
			? reportWithoutInspection(context, decision)
			: reportInspection(context, decision))
	} finally {
		// let the label ask again, whether or not the report went through
		if (decision.startPath === "asked") {
			await removeLabel(client, { pullRequest: decision.pullRequest, label: settings.label })
		}
	}
}

// answer a pull request that starts no inspection: copy an earlier result, or say why
async function reportWithoutInspection(context: ReportContext, decision: ReportDecision): Promise<void> {
	const { client, settings } = context
	const { note, pullRequest, headCommit, upgrade } = decision
	if (note === "cap") {
		await reportCap(context, { pullRequest, headCommit })
		return
	}

	// give a person who asked the reason there is no single upgrade
	if (note !== "status-copy") {
		const comment = toNotInspectedComment({ kind: "no-target", reason: note }, settings.label)
		await replaceComment(client, { pullRequest, body: comment })
		return
	}

	// copy the result of the recorded inspection to the new head
	const inspectionRecord =
		upgrade && (await readInspectionRecord(client, { dependency: upgrade.dependency, to: upgrade.to }))
	if (inspectionRecord?.status && inspectionRecord.pullRequest === pullRequest && headCommit) {
		await setStatus(client, {
			commit: headCommit,
			status: inspectionRecord.status,
			targetUrl: toStatusUrl(context, inspectionRecord.status),
		})
	}
}

async function reportCap(
	{ client, settings, environment }: ReportContext,
	{ pullRequest, headCommit }: { pullRequest: number; headCommit?: string },
): Promise<void> {
	// end the wait of a job that reads the status
	const description = `Not inspected: the weekly cost cap of ${toUsd(settings.weeklyCostCapUsd)} is reached`
	if (headCommit) {
		const status = { state: "error" as const, description }
		await setStatus(client, { commit: headCommit, status, targetUrl: toRunUrl(environment) })
	}

	// comment once unless the caller asked for the status only
	if (settings.atCap === "comment") {
		const comment = toNotInspectedComment({ kind: "cap", weeklyCostCapUsd: settings.weeklyCostCapUsd }, settings.label)
		await replaceComment(client, { pullRequest, body: comment })
	}
}

// end an inspection the inspect step started, whether it finished or not
async function reportInspection(context: ReportContext, decision: InspectDecision): Promise<void> {
	const { client, environment } = context
	const { pullRequest, headCommit, baseCommit, upgrade } = decision
	const output = toOutputFolder(environment)
	const state = await readState(output)
	if (state.phase === "lost") {
		return
	}

	// answer a cap that was reached between the two steps
	if (state.phase === "capped") {
		await reportCap(context, { pullRequest, headCommit })
		return
	}

	// say that an inspection which never started could not start
	const targetUrl = toRunUrl(environment)
	if (state.phase === "blocked") {
		const status = { state: "error" as const, description: "The inspection could not start. See the workflow run" }
		await setStatus(client, { commit: headCommit, status, targetUrl })
		return
	}

	// read the result, the pull request that holds its patch and the status they give
	const report = await readReport(output)
	const savedUpgrade = report?.upgrades.find((item) => item.dependency === upgrade.dependency && item.to === upgrade.to)
	const repairBranch = state.repairBranch ?? toPatchBranch(upgrade, state.baseBranch)
	const repairPullRequest = savedUpgrade?.patches.length
		? await readRepairPullRequest(client, { branch: repairBranch, baseBranch: state.baseBranch }).catch(() => undefined)
		: undefined

	// give the status and the inspection record the limit that stopped it
	const limitReachedText = toSavedLimitReachedText({ state, report, savedUpgrade })
	const status = toStatus({ savedUpgrade, state, repairPullRequest, limitReachedText })
	const startedAt = state.startedAt ?? new Date(context.now).toISOString()
	const inspectionRecord = { dependency: upgrade.dependency, to: upgrade.to, pullRequest, startedAt, status }

	// attempt every write, so one that fails leaves no pending status, uncounted cost or unfinished inspection record
	const writeComment = async (): Promise<void> => {
		const comment = toComment({ context, decision, state, report, savedUpgrade, repairPullRequest, limitReachedText })
		await replaceComment(client, { pullRequest, body: comment })
	}
	const writes = await Promise.allSettled([
		setStatus(client, { commit: headCommit, status, targetUrl: toStatusUrl(context, status) }),
		setStatusOnNewHead(context, { decision, status }),
		addSpend({ context, baseCommit, state, report, spend: await readSpend(output), hasResult: Boolean(savedUpgrade) }),
		writeInspectionRecord(client, { inspectionRecord, baseCommit }),
		writeComment(),
	])
	const failedWrite = writes.find((write) => write.status === "rejected")
	if (failedWrite) {
		throw failedWrite.reason
	}
}

// give a head the pull request moved to during the inspection the same status, when it holds the same upgrade
async function setStatusOnNewHead(
	context: ReportContext,
	{ decision, status }: { decision: InspectDecision; status: InspectionOutcome },
): Promise<void> {
	const target = await context.readTarget()
	if (!("upgrade" in target) || target.headCommit === decision.headCommit) {
		return
	}

	// a new head with another version or another base has not been inspected
	const { dependency, to } = decision.upgrade
	const isSameUpgrade = target.upgrade.dependency === dependency && target.upgrade.to === to
	if (isSameUpgrade && target.baseCommit === decision.baseCommit) {
		await setStatus(context.client, { commit: target.headCommit, status, targetUrl: toStatusUrl(context, status) })
	}
}

// name the limit that stopped the job, the Inspection or the untested upgrade's first check
function toSavedLimitReachedText({
	state,
	report,
	savedUpgrade,
}: {
	state: InspectState
	report?: SavedReport
	savedUpgrade?: SavedUpgrade
}): string | undefined {
	// take the limit from the state, the report or an untested check, in that order
	const checks =
		savedUpgrade?.verdict === "Untested" ? [savedUpgrade.install, savedUpgrade.typecheck, savedUpgrade.tests] : []
	const limitReached =
		state.limitReached ?? report?.limitReached ?? checks.find((check) => check.limitReached)?.limitReached
	return limitReached && toWorkflowLimitReachedText(limitReached)
}

function toStatus({
	savedUpgrade,
	state,
	repairPullRequest,
	limitReachedText,
}: {
	savedUpgrade?: SavedUpgrade
	state: InspectState
	repairPullRequest?: number
	limitReachedText?: string
}): InspectionOutcome {
	// name the limit that left the upgrade untested or ended the inspection
	if (limitReachedText && (!savedUpgrade || savedUpgrade.verdict === "Untested")) {
		return { state: "error", description: limitReachedText }
	}

	// name the Verdict, and for a fix that lives in another pull request, where it is
	if (savedUpgrade) {
		const { verdict } = savedUpgrade
		const status = { state: commitStateByVerdict[verdict], description: `Verdict: ${verdict}` }
		if (verdict !== "Fixed" && verdict !== "Fixed with test changes") {
			return status
		}

		// fail the dependency pull request's head and link the fix when one is open
		return repairPullRequest
			? {
					...status,
					description: `${status.description}. The fix is in #${repairPullRequest}`,
					repairPullRequest,
				}
			: { ...status, description: `${status.description}. No pull request holds the fix` }
	}

	// tell a rejected version from an inspection that ended early
	const description = state.rejection
		? "The version was rejected before any sandbox started"
		: "The inspection did not finish"
	return { state: "error", description }
}

function toComment({
	context,
	decision,
	state,
	report,
	savedUpgrade,
	repairPullRequest,
	limitReachedText,
}: {
	context: ReportContext
	decision: InspectDecision
	state: InspectState

	// the saved result, the pull request that holds its patch and the limit that stopped it
	report?: SavedReport
	savedUpgrade?: SavedUpgrade
	repairPullRequest?: number
	limitReachedText?: string
}): string {
	// say that an inspection without a result was rejected, reached a limit or did not finish
	const { settings, environment, client } = context
	const { upgrade, baseCommit, movedWith } = decision
	if (!savedUpgrade) {
		return toNotInspectedComment(toNotInspected({ state, upgrade, limitReachedText, environment }), settings.label)
	}

	// compare the packages the patch moves with the packages the dependency pull request moves
	const patchDependencies = savedUpgrade.newDependencies.map((item) => item.name).filter(isPackageName)
	const pullRequestDependencies = movedWith.map((item) => item.dependency)
	const repairPullRequestUrl = repairPullRequest ? toPullRequestUrl(client, repairPullRequest) : undefined
	const costs = report?.runtimeUsage && toUsageCosts(report.runtimeUsage)

	// show only values the report or the target sets
	const inspectedUpgrade: InspectedUpgrade = {
		dependency: upgrade.dependency,
		to: upgrade.to,
		baseCommit,
		verdict: savedUpgrade.verdict,
		checks: {
			install: savedUpgrade.install.status,
			typecheck: savedUpgrade.typecheck.status,
			tests: savedUpgrade.tests.status,
		},
		hasPatch: savedUpgrade.patches.length > 0,
		repairPullRequestUrl,
		patchOnlyDependencies: patchDependencies.filter((name) => !pullRequestDependencies.includes(name)),
		pullRequestOnlyDependencies: pullRequestDependencies.filter((name) => !patchDependencies.includes(name)),
		limitReachedText,
		modelCostUsd: costs?.modelUsd,
		sandboxCostUsd: costs?.sandboxUsd,
		reportUrl: toReportUrl(environment),
	}
	return toInspectedComment(inspectedUpgrade)
}

// the inspect step's state, the upgrade, the limit that stopped it and the job's environment
type ToNotInspectedOptions = {
	state: InspectState
	upgrade: InspectDecision["upgrade"]
	limitReachedText?: string
	environment: NodeJS.ProcessEnv
}

// prefer a rejection, then a reached limit, then an inspection that did not finish
function toNotInspected({ state, upgrade, limitReachedText, environment }: ToNotInspectedOptions): NotInspected {
	if (state.rejection) {
		return { kind: "rejected", rejection: state.rejection }
	}

	// link the workflow run for an inspection that stopped early
	const unfinishedFields = { dependency: upgrade.dependency, to: upgrade.to, runUrl: toRunUrl(environment) }
	if (limitReachedText) {
		return { kind: "limit-reached", limitReachedText, ...unfinishedFields }
	}
	return { kind: "did-not-finish", ...unfinishedFields }
}

// find the number of the open pull request on the repair's branch, into its base when one is recorded
async function readRepairPullRequest(
	client: GithubClient,
	{ branch, baseBranch }: { branch: string; baseBranch?: string },
): Promise<number | undefined> {
	const [owner] = client.repository.split("/")
	const head = encodeURIComponent(`${owner}:${branch}`)
	const baseFilter = baseBranch ? `&base=${encodeURIComponent(baseBranch)}` : ""
	const answer = await client.get(`/pulls?state=open&head=${head}${baseFilter}`)
	const number = readProperty(answer.body, 0, "number")
	return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined
}

// build a pull request's address from this repository's name, never from stored text
function toPullRequestUrl(client: GithubClient, pullRequest: number): string {
	return `https://github.com/${client.repository}/pull/${pullRequest}`
}

// link a status to the pull request that holds the fix, or to the workflow run
function toStatusUrl({ client, environment }: ReportContext, status: InspectionOutcome): string | undefined {
	return status.repairPullRequest ? toPullRequestUrl(client, status.repairPullRequest) : toRunUrl(environment)
}

// link the saved report's artifact, or the workflow run that holds it
function toReportUrl(environment: NodeJS.ProcessEnv): string | undefined {
	const artifactUrl = environment.HEALTH_CODE_ARTIFACT_URL?.trim() ?? ""
	const isArtifact = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+\/artifacts\/\d+$/.test(artifactUrl)
	return isArtifact ? artifactUrl : toRunUrl(environment)
}

// add the inspection's cost to the week. a rejected version started no sandbox and costs nothing
async function addSpend({
	context,
	baseCommit,
	state,
	report,
	spend,
	hasResult,
}: {
	context: ReportContext
	baseCommit: string
	state: InspectState
	report?: SavedReport
	spend?: SavedUsage
	hasResult: boolean
}): Promise<void> {
	// skip a version that was rejected before any sandbox started
	if (!hasResult && state.rejection) {
		return
	}

	// count the measured cost, and the cost limit the run had only when nothing was measured
	const usage = report?.runtimeUsage ?? spend
	const measuredUsd = usage && toUsageCosts(usage).totalUsd
	const costLimitUsd = state.costLimitUsd ?? report?.limits?.maxCostUsd ?? context.settings.maxCostUsd
	await addWeekSpend(context.client, { usd: measuredUsd ?? costLimitUsd, baseCommit, now: context.now })
}
