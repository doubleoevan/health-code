import { createHash } from "node:crypto"
import type {
	Baseline,
	InspectionReport,
	ModelRequestSandboxInspectionReport,
	TestFailure,
	UpgradeMenu,
	UpgradeReportV2,
} from "health-code"
import { limitSettings, testInventorySummarySchema, toInspectionMode, toReleaseAgeNotice } from "health-code"
import {
	type Citation,
	type PatchLink,
	type PublishedReport,
	type SiteEvent,
	toCheckText,
	type UpgradeCard,
} from "../report.ts"

// replace repository output in a report without a verified license
export const unlicensedOutputReason = "Output hidden because no open source license was verified."

export type InspectionOutput = {
	report: InspectionReport | ModelRequestSandboxInspectionReport
	upgradeMenu?: Pick<UpgradeMenu, "unreadable" | "minimumReleaseAge">
}

// the largest Patch the site publishes, and what an upgrade says about a larger one
export const maxPatchBytes = limitSettings.patchSize.ceiling
const oversizedPatchMessage = `The tested patch is larger than ${maxPatchBytes / 1024 / 1024} MiB, so the health inspector did not publish it.`

// the source report, its public projection and the Patch mailboxes published with it, keyed by SHA-256
export type Publication = {
	original: InspectionOutput["report"]
	card: PublishedReport
	blobs: Map<string, string>
}

// the checks to describe and whether the repository has a verified license
type ChecksOptions = { checks: Baseline; isLicensed: boolean }

// describe each check, naming failing tests only for a licensed repository
function toChecks({ checks, isLicensed }: ChecksOptions): UpgradeCard["checks"] {
	return {
		install: toCheckText({ check: checks.install, isLicensed }),
		typecheck: toCheckText({ check: checks.typecheck, isLicensed }),
		tests: toCheckText({ check: checks.tests, isLicensed }),
	}
}

// say when a replayed patch fails only what already failed in the Baseline. only a licensed report has patches
function toPatchChecks(checks: Baseline, baseline: Baseline): UpgradeCard["checks"] {
	const patchChecks = toChecks({ checks, isLicensed: true })
	for (const checkName of ["typecheck", "tests"] as const) {
		const check = checks[checkName]
		const baselineCheck = baseline[checkName]
		if (check.status !== "failed" || baselineCheck.status !== "failed" || !check.failingTests.length) {
			continue
		}

		// compare failures by workspace and test or file identity
		const toFailureKey = (test: TestFailure): string => JSON.stringify([test.workspace, test.file, test.name])
		const baselineFailureKeys = new Set(baselineCheck.failingTests.map(toFailureKey))

		// Replace the long name list with the totals when nothing new fails.
		if (check.failingTests.every((test) => baselineFailureKeys.has(toFailureKey(test)))) {
			const counts = check.inventory?.counts
			const totals = counts ? ` · ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped` : ""
			patchChecks[checkName] = `only the failures from before the upgrade remain${totals}`
		}
	}
	return patchChecks
}

function toUntestedReason(upgrade: InspectionReport["upgrades"][number]): string | undefined {
	if (upgrade.result.status !== "untested") {
		return undefined
	}

	// Explain skipped checks only when neither has recorded an execution.
	const install = upgrade.install
	if (install.status === "untested" && ["interrupted", "command-timeout"].includes(install.reason)) {
		const checksDidNotRun = [upgrade.typecheck, upgrade.tests].every(
			(check) =>
				check.status === "untested" &&
				check.evidence.length === 0 &&
				["not-run", "install-failed", "incomplete-observation"].includes(check.reason),
		)
		if (checksDidNotRun) {
			const detail = install.reason === "interrupted" ? upgrade.result.detail : install.detail
			return [detail ?? "The upgrade install did not finish.", "The upgraded typecheck and tests did not run."].join(
				" ",
			)
		}
	}
	return upgrade.result.detail ?? upgrade.result.reason
}

function toCitation(locator: UpgradeReportV2["locators"][number]): Citation {
	return { label: [locator.file, locator.line, locator.reason].filter(Boolean).join(" · "), url: locator.url }
}

function toUsage(receipts: UpgradeReportV2["modelUsage"]): UpgradeCard["usage"] {
	if (!receipts.length) {
		return undefined
	}

	// total only the usage measurements supplied by the model
	const sum = (field: "costUsd" | "reservedUsd" | "outputTokens"): number | undefined => {
		const values = receipts.flatMap((receipt) => receipt[field] ?? [])
		return values.length ? values.reduce((total, value) => total + value, 0) : undefined
	}
	return {
		modelCost: sum("costUsd"),
		reserved: sum("reservedUsd"),
		outputTokens: sum("outputTokens"),
		partialTokens: receipts.some((receipt) => receipt.outputTokens === undefined),
	}
}

// hide repository output in an unlicensed report
function toTestFileErrors(check: Baseline["tests"], license: string | null): UpgradeCard["testFileErrors"] {
	const inventory = testInventorySummarySchema.safeParse(check.inventory)
	return inventory.data?.testFileErrors.map((error) => (license ? error : { ...error, reason: unlicensedOutputReason }))
}

/**
 * Builds the public report from the library report and verifies every Patch digest before publication.
 */
export function publishReport(output: InspectionOutput, license: string | null): Publication {
	const { report } = output
	const blobs = new Map<string, string>()

	// collect links and mailboxes from the same verified patch series
	function collectPatches(sources: UpgradeReportV2["patches"], unpublishedIds: Set<string>): PatchLink[] {
		const patches: PatchLink[] = []
		const byId = new Map(sources.map((patch) => [patch.id, patch.digest]))
		for (const patch of sources) {
			// recompute the digest from the mailbox before publication
			const digest = createHash("sha256").update(patch.mailbox, "utf8").digest("hex")
			if (digest !== patch.digest) {
				throw new Error("Patch verification failed")
			}

			// publish downloadable bytes and prompts only for licensed repositories and Patches under the size limit
			if (license && !unpublishedIds.has(patch.id)) {
				// Publish each prerequisite at its content-addressed URL.
				blobs.set(digest, patch.mailbox)
				patches.push({
					digest,
					role: patch.role,
					base: patch.base,
					prompt: patch.prompt,
					testedTip: patch.testedTip,
					prerequisite: toPrerequisiteDigest(patch.prerequisite, byId),
					checks: patch.verification && toPatchChecks(patch.verification, report.baseline),
				})
			}
		}
		return patches
	}

	// project both report versions into the public report format
	const upgrades = report.upgrades.map((upgrade, index): UpgradeCard => {
		const upgradeV2 = report.version === 2 ? report.upgrades[index] : undefined
		const unpublishedIds = toUnpublishedPatchIds(upgradeV2?.patches ?? [])
		const patches = collectPatches(upgradeV2?.patches ?? [], unpublishedIds)
		const hasUnpublishedPatch = unpublishedIds.size > 0
		return {
			dependency: upgrade.dependency,
			coverage: upgrade.coverage,
			reusedFromInspectionId: upgradeV2?.reusedFromInspectionId ?? upgradeV2?.reusedFrom,
			from: upgrade.from,
			to: upgrade.to,
			checks: toChecks({ checks: upgrade, isLicensed: Boolean(license) }),
			testFileErrors: toTestFileErrors(upgrade.tests, license),
			observation: upgrade.observation,
			verdict: upgradeV2?.verdict,
			reason: upgradeV2?.diagnosis?.stopReason,
			untestedReason: toUntestedReason(upgrade),
			testChanges: upgradeV2?.patches.flatMap((patch) =>
				patch.commits.filter((commit) => commit.flag === "test").map((commit) => commit.reason ?? commit.subject),
			),
			summary: upgradeV2?.releaseSummary.text,
			matches:
				// preserve the release citation and adoption outcome for each feature match
				upgradeV2?.featureMatches.map((match) => ({
					label: match.feature,
					url: match.location.url,
					replacement: match.replacement,
					quotation: match.directQuote,
					source: match.source,
					location: toCitation(match.location),
					callSites: match.callSites?.map(toCitation),
					adoptionOutcome: match.disposition,
				})) ?? [],

			// link newly added dependencies to the published patch containing their commit
			addedDependencies: upgradeV2?.newDependencies.map((dependency) => {
				const digest = upgradeV2.patches.find((patch) =>
					patch.commits.some((commit) => commit.sha === dependency.commit),
				)?.digest
				return { ...dependency, patch: digest && blobs.has(digest) ? digest : undefined }
			}),
			usage: upgradeV2 && toUsage(upgradeV2.modelUsage),
			diagnostics: upgradeV2?.locators.map(toCitation) ?? [],
			sizeBytes: upgradeV2?.installSize.delta,
			patches,
			...(license && hasUnpublishedPatch && { patchIssue: oversizedPatchMessage }),
		}
	})

	// retain the source report separately from its public projection
	const releaseAge = output.upgradeMenu?.minimumReleaseAge
	return {
		original: report,
		blobs,
		card: {
			version: 1,
			upgradeMenu: toInspectionMode(report.selection) === "listUpgrades" ? report.selection.eligible : undefined,
			promptVersions: report.promptVersions,
			repository: report.repository,
			baseline: toChecks({ checks: report.baseline, isLicensed: Boolean(license) }),
			stoppedReason: report.stoppedReason,
			omitted: report.selection.omitted.map((upgrade) => `${upgrade.dependency}@${upgrade.to}`),
			baselineTestFileErrors: toTestFileErrors(report.baseline.tests, license),
			registryLookupIssue: report.selection.registryLookupIssue,
			detection: "reason" in report.packageManager ? report.packageManager.reason : undefined,
			...(output.upgradeMenu?.unreadable && { unreadable: output.upgradeMenu.unreadable }),
			...(releaseAge?.isAssumed && { releaseAgeNotice: toReleaseAgeNotice(releaseAge) }),
			license,
			upgrades,
		},
	}
}

// leave unpublished each Patch past the size limit and each Patch that requires an unpublished one
function toUnpublishedPatchIds(patches: UpgradeReportV2["patches"]): Set<string> {
	const unpublishedIds = new Set(
		patches.filter((patch) => Buffer.byteLength(patch.mailbox, "utf8") > maxPatchBytes).map((patch) => patch.id),
	)
	for (const patch of patches) {
		if (patch.prerequisite && unpublishedIds.has(patch.prerequisite)) {
			unpublishedIds.add(patch.id)
		}
	}
	return unpublishedIds
}

function toPrerequisiteDigest(id: string | undefined, byId: Map<string, string>): string | undefined {
	if (!id) {
		return undefined
	}

	// Resolve the stored patch identity before handing out its URL.
	const digest = byId.get(id)
	if (!digest) {
		throw new Error("Missing patch prerequisite")
	}
	return digest
}

/**
 * Reads a stored report and restores the fields that older reports named differently.
 */
export function readPublishedReport(json: string): PublishedReport {
	const report: PublishedReport & { menu?: PublishedReport["upgradeMenu"] } = JSON.parse(json)
	if (report.menu) {
		report.upgradeMenu ??= report.menu
		delete report.menu
	}

	// preserve source links in reports published with the original field name
	for (const upgrade of report.upgrades) {
		if ("reusedFrom" in upgrade && typeof upgrade.reusedFrom === "string") {
			upgrade.reusedFromInspectionId ??= upgrade.reusedFrom
			delete upgrade.reusedFrom
		}
	}
	return report
}

/**
 * Restores a report's registry lookup reason from the earlier field name, or from the timeline when an empty report
 * has none.
 */
export function restoreRegistryLookupIssue(report: PublishedReport, events: SiteEvent[]): void {
	// preserve the reason on reports saved with the earlier field name
	if (!report.registryLookupIssue && "discoveryIssue" in report && typeof report.discoveryIssue === "string") {
		report.registryLookupIssue = report.discoveryIssue
	}

	// recover the reason from the timeline when an empty report has none
	const hasFailedRegistryStep = events.some(
		(event) => event.type === "step.finished" && event.summary === "registry" && event.status === "failed",
	)
	if (!report.registryLookupIssue && !report.upgrades.length && hasFailedRegistryStep) {
		report.registryLookupIssue = "Couldn’t list available upgrades: registry lookup failed."
	}
}
