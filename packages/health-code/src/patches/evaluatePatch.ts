import { createHash } from "node:crypto"
import { z } from "zod"
import type { CodeFeatureMatch, Patch, PatchVerification } from "../agentContracts.ts"
import { rethrowInspectionFailure } from "../collectEvents.ts"
import { InspectionError, PatchOutputTooLargeError, SandboxUnavailableError } from "../contracts.ts"
import type { ModelInspection } from "../inspection/inspectModels.ts"
import { LimitReachedError } from "../limitReached.ts"
import { mebibyte } from "../limitSettings.ts"
import { hasSecret } from "../redactSecrets.ts"
import { attemptUpgrade } from "./attemptUpgrade.ts"
import { bumpManifest, toManifestPath } from "./bumpManifest.ts"
import { formatManifest } from "./formatManifest.ts"
import { toAttemptLimitError } from "./toAttemptLimitError.ts"
import {
	type CandidateCommits,
	cleanInstall,
	NewTestFailureError,
	type PatchEvidence,
	recordCommit,
	requireBaseline,
	trackedLockfile,
	verifyManifest,
	verifyTree,
	workspace,
} from "./verifyCandidate.ts"

export async function evaluatePatch(
	modelInspection: ModelInspection,
	evidence: PatchEvidence,
	match?: CodeFeatureMatch,
): Promise<void> {
	const { report, inspectionReport, context } = evidence
	const confirmed = hasConfirmedFailure(report)
	const actions: string[] = []
	let attemptStart: number | undefined
	try {
		// require independently verified baseline and upgrade evidence
		requireBaseline(evidence)
		if (!match && report.result.status !== "passed" && !confirmed) {
			throw new Error("Upgrade lacks a confirmed result")
		}
		const parent = match ? report.patches[0]?.testedTip : inspectionReport.repository.commit

		// require a tested upgrade commit before feature adoption
		if (!parent) {
			throw new Error("Feature patch requires a verified upgrade")
		}
		const state: CandidateCommits = {
			base: parent,
			tip: parent,
			commits: [],
			dependencies: [],
			files: new Map(),
			actions,
			testChanged: false,
			expectedCases: [],
		}

		// restore the verified prerequisite or build the initial upgrade
		if (match) {
			await workspace(evidence, { kind: "restore", tip: parent })
		} else {
			await commitUpgrade(evidence, state)
			state.bumpTip = state.tip
		}

		// invoke an agent only for a confirmed failure or adoption
		if (confirmed || match) {
			attemptStart = Date.now()
			await attemptUpgrade(modelInspection, evidence, state, match)
		}

		// give the Final patch check its own window
		context.attemptEnd = undefined
		const finalCheck = (): ReturnType<typeof preparePatch> => preparePatch(evidence, state, match)
		const patch = await context.group({
			stage: "setup",
			label: "Final patch check",
			work: finalCheck,
			windowMs: context.finalCheckWindowMs(),
		})
		acceptPatch({ report, state, confirmed, match, patch })
	} catch (error) {
		// distinguish terminal inspection failures from patch rejection
		rethrowInspectionFailure(error, context)
		recordRejection({ error, context, report, match, confirmed, actions })

		// Return the completed evidence when the runtime disappears during verification.
		if (error instanceof SandboxUnavailableError) {
			throw error
		}
	} finally {
		if (attemptStart !== undefined) {
			report.attemptDurationMs ??= {}
			report.attemptDurationMs[match ? "featureAdoption" : "repair"] = Date.now() - attemptStart
		}

		// clear attempt state before evaluating another upgrade
		modelInspection.attempt = undefined
		evidence.context.attemptEnd = undefined
	}
}

function acceptPatch({
	report,
	state,
	confirmed,
	match,
	patch,
}: {
	report: PatchEvidence["report"]
	state: CandidateCommits
	confirmed: boolean
	match?: CodeFeatureMatch
	patch: Patch
}): void {
	// attach the verified patch to its upgrade report
	report.patches.push(patch)
	if (match) {
		report.newDependencies.push(...state.dependencies)
		match.patchId = patch.id
		match.disposition = "adopted"
	} else {
		// distinguish a successful repair from an unchanged passing upgrade
		report.verdict = confirmed ? (state.testChanged ? "Fixed with test changes" : "Fixed") : "Passes as is"
		report.newDependencies = state.dependencies
	}
}

// name the Patch size limit and the option that raises it
function toPatchSizeError(maxPatchBytes: number): Error {
	const size = `${(maxPatchBytes / mebibyte).toLocaleString("en-US")} MiB`
	return new Error(`The tested patch is larger than ${size}. Raise limits.maxPatchBytes to export it.`)
}

async function preparePatch(
	evidence: PatchEvidence,
	state: CandidateCommits,
	match?: CodeFeatureMatch,
): Promise<Patch> {
	const { report } = evidence

	// require a lockfile resolved by the bump or a committed dependency change
	const isResolved = !state.unresolvedBump || (state.dependencies.length > 0 && (await hasUpgradedVersions(evidence)))
	if (!isResolved) {
		throw new Error("The initial upgrade lockfile could not be independently resolved")
	}
	await orderCommits(evidence, state)
	await workspace(evidence, { kind: "restore", tip: state.tip })

	// verify the restored candidate before exporting replayed mailbox bytes
	const verification = await verifyTree(evidence, state).catch((error) => rerunNewFailure({ evidence, state, error }))
	const mailbox = await workspace(evidence, { kind: "export", base: state.base, tip: state.tip }).catch((error) => {
		throw error instanceof PatchOutputTooLargeError ? toPatchSizeError(evidence.context.maxPatchBytes) : error
	})

	// leave unpublished a Patch past the size limit, a malformed mailbox and one that holds a credential
	if (Buffer.byteLength(mailbox, "utf8") > evidence.context.maxPatchBytes) {
		throw toPatchSizeError(evidence.context.maxPatchBytes)
	}
	if (!mailbox.startsWith("From ") || hasSecret(mailbox)) {
		throw new Error("Patch replay unavailable")
	}

	// bind patch identity to the exact exported bytes
	const digest = createHash("sha256").update(mailbox, "utf8").digest("hex")
	const role = match ? "feature" : "upgrade"
	evidence.context.prompts.record("applyPatch")
	return {
		id: digest,
		verification,
		role,
		base: state.base,
		testedTip: state.tip,
		commits: state.commits,
		mailbox,
		digest,
		filename: `${role}-${digest.slice(0, 12)}.patch`,
		...(match ? { prerequisite: report.patches[0]?.id } : {}),
		prompt: evidence.context.prompts.template("applyPatch").body.replace("{{base}}", () => state.base),
	}
}

async function commitUpgrade(evidence: PatchEvidence, state: CandidateCommits): Promise<void> {
	const { adapter, report } = evidence
	requireBaseline(evidence)

	// recreate the initial version bump from the baseline
	await adapter.resetProject()
	const bumped = await adapter.bumpDependency(report)
	const failedInstall =
		bumped.check.status === "failed" && report.install.status === "failed" && hasConfirmedFailure(report)
	if ((!failedInstall && bumped.check.status !== "passed") || !cleanInstall(bumped.observation, evidence.baseInstall)) {
		throw new Error("Bump installation failed its independent check")
	}

	// determine the workspace manifests and lockfile affected by the bump
	const manifests = Object.keys(report.from).map(toManifestPath)
	const lock = trackedLockfile(evidence)
	if (failedInstall) {
		await adapter.resetProject()
	}
	const expected = new Map<string, object>()

	// reconstruct the allowed manifest edits from each committed original
	for (const file of manifests) {
		const text = await workspace(evidence, { kind: "read", file, revision: state.base })
		const original = JSON.parse(text)
		bumpManifest({
			dir: file === "package.json" ? "." : file.slice(0, -13),
			manifest: original,
			name: report.dependency,
			target: report.to,
		})
		expected.set(file, original)

		// write the expected manifest when the initial install failed
		if (failedInstall) {
			await workspace(evidence, { kind: "edit", file, contents: formatManifest(text, original) })
		}
	}
	if (failedInstall) {
		state.unresolvedBump = !(await resolvedUpgradeLock(evidence))
	}

	// verify each resulting manifest before recording the version change
	for (const [file, manifest] of expected) {
		await verifyManifest(evidence, file, manifest)
	}
	const files = state.unresolvedBump ? manifests : [...manifests, lock]
	await recordCommit(evidence, state, `chore: upgrade ${report.dependency} to ${report.to}`, files)
}
async function resolvedUpgradeLock(evidence: PatchEvidence): Promise<boolean> {
	// resolve the lockfile independently under baseline observation rules
	requireBaseline(evidence)
	const { adapter } = evidence
	const resolved = await adapter.resolveLock()
	if (!cleanInstall(resolved.observation, evidence.baseInstall)) {
		throw new Error("Lockfile resolution observation failed")
	}

	return resolved.check.status === "passed" && (await hasUpgradedVersions(evidence))
}

// require the intended version in every declaring workspace
async function hasUpgradedVersions({ adapter, context, report }: PatchEvidence): Promise<boolean> {
	const project = await adapter.data(["detect"]).catch((error: unknown) => {
		rethrowInspectionFailure(error, context)
		return undefined
	})

	// validate detected workspace versions against the target
	const metadata = z.object({ sources: z.record(z.string(), z.record(z.string(), z.string())) }).safeParse(project)
	const versions = metadata.success ? metadata.data.sources[report.dependency] : undefined
	return Object.keys(report.from).every((dir) => versions?.[dir] === report.to)
}
function hasConfirmedFailure(report: PatchEvidence["report"]): boolean {
	// use confirmed install, typecheck or test evidence to identify a repair candidate
	return (
		report.result.status === "failed" &&
		[report.install, report.typecheck, report.tests].some(
			(stage) =>
				stage.status === "failed" &&
				stage.attempts?.length === 2 &&
				stage.attempts.every((attempt) => attempt.status === "failed"),
		)
	)
}
function recordRejection({
	error: thrown,
	context,
	report,
	match,
	confirmed,
	actions,
}: {
	error: unknown
	context: PatchEvidence["context"]
	report: PatchEvidence["report"]
	match?: CodeFeatureMatch
	confirmed: boolean
	actions: string[]
}): void {
	// name the attempt's own limit and count it as a tried repair
	const error = toAttemptLimitError({ error: thrown, context, role: match ? "featureAdoption" : "repair" })
	if (error !== thrown && error instanceof Error) {
		actions.push(error.message)
	}

	// record why a feature adoption attempt stopped, and the limit that stopped it
	const reason = error instanceof Error ? error.message.slice(0, 600) : "Patch evidence unavailable"
	const limitReached = error instanceof LimitReachedError ? error.limitReached : undefined
	if (match) {
		match.disposition = reason
		Object.assign(match, limitReached && { limitReached })
		return
	}
	if (
		// classify credential and provider failures as untested
		error instanceof InspectionError &&
		["credential-binding", "patch-workspace", "sandbox-unavailable"].includes(error.code)
	) {
		confirmed = false
	}
	report.verdict = confirmed && actions.length ? "Can't fix" : "Untested"

	// retain the bounded diagnosis and attempted repairs
	report.diagnosis = {
		stopReason: reason,
		actions,
		breakingChange: report.releaseSummary.text,
		...(limitReached && { limitReached }),
	}
}

type RerunNewFailureOptions = { evidence: PatchEvidence; state: CandidateCommits; error: unknown }

// rerun a new test failure once on the restored tree, and keep the Patch only after a clean second run
async function rerunNewFailure({ evidence, state, error }: RerunNewFailureOptions): Promise<PatchVerification> {
	if (!(error instanceof NewTestFailureError)) {
		throw error
	}

	// give the restore and the rerun a whole run's time, however long the first run took
	evidence.context.extendGroup(evidence.context.finalCheckRunMs())
	await workspace(evidence, { kind: "restore", tip: state.tip })
	return { ...(await verifyTree(evidence, state)), unconfirmedCases: error.failedCases }
}

async function orderCommits(evidence: PatchEvidence, state: CandidateCommits): Promise<void> {
	const [first, ...rest] = state.commits
	if (!first) {
		throw new Error("Empty patch series")
	}

	// keep the initial upgrade first and order the remaining commits by role
	const rank = (commit: CandidateCommits["commits"][number]): number =>
		commit.flag === "dependency" ? 0 : commit.flag === "test" ? 2 : 1
	const ordered = [first, ...rest.sort((a, b) => rank(a) - rank(b))]
	if (ordered.every((commit, i) => commit === state.commits[i])) {
		return
	}

	// ask the protected workspace to rebuild the series in the requested order
	const answer: unknown = JSON.parse(
		await workspace(evidence, {
			kind: "order",
			base: state.base,
			tip: state.tip,
			commits: ordered.map((commit) => commit.sha),
		}),
	)

	// verify the number and format of the rewritten commit ids
	if (
		!Array.isArray(answer) ||
		answer.length !== ordered.length ||
		!answer.every((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha))
	) {
		throw new Error("Invalid reordered patch history")
	}
	for (const [i, commit] of ordered.entries()) {
		// update dependency evidence to reference each rewritten commit
		const dependencies = state.dependencies.filter((entry) => entry.commit === commit.sha)
		commit.sha = answer[i]
		for (const dependency of dependencies) {
			dependency.commit = commit.sha
		}
	}

	// point the candidate at the rewritten commit series
	state.commits = ordered
	state.tip = answer.at(-1)
}
