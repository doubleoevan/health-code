import { NodeAdapter, skippedUpgrade, toUntestedBaseline } from "../checks/checkProject.ts"
import { confirmBaselineTests } from "../checks/confirmCheck.ts"
import { inspectUpgrade } from "../checks/inspectUpgrade.ts"
import { preservePartialReport, retainCompletedChecks, type SpentWindow } from "../checks/preservePartialReport.ts"
import { sizeBytes } from "../checks/readUpgradeEvidence.ts"
import type { InspectionContext } from "../collectEvents.ts"
import type { InspectionReport, Sandbox } from "../contracts.ts"
import { readPatchVerificationInputs } from "../patches/verifyCandidate.ts"
import { toUpgradeKey } from "../upgrades/selectUpgrades.ts"
import type { ModelInspection } from "./inspectModels.ts"

export async function inspectProject({
	context,
	sandbox,
	repository,
	modelInspection,
	previous,
}: {
	context: InspectionContext
	sandbox: Sandbox
	repository: InspectionReport["repository"]
	modelInspection?: ModelInspection
	previous?: InspectionReport
}): Promise<InspectionReport> {
	// Establish independent project state for each verified checkout.
	const adapter = new NodeAdapter(context, sandbox)
	adapter.watchChecks = !!modelInspection
	const inspectionReport: InspectionReport = {
		version: 1,
		inspectionId: context.id,
		repository,
		packageManager: { reason: "project-not-detected" },
		baseline: toUntestedBaseline("not-run"),
		selection: previous?.selection.selected.length
			? { ...previous.selection, skipped: previous.selection.skipped.slice(0, -1) }
			: {
					mode: context.options.mode,
					limit: context.maximum,
					selected: [],
					eligible: [],
					omitted: [],
					skipped: [],
				},
		upgrades: [],
		timeline: context.timeline,
	}
	try {
		// restore the inspected tree before detecting the project
		await adapter.resetProject()
		await adapter.installDeclaredPackageManager()
		const project = await adapter.detectProject()
		inspectionReport.packageManager = {
			name: project.manager,
			version: project.version,
			...adapter.packageManagerSource,
		}
		if (!inspectionReport.selection.selected.length) {
			Object.assign(inspectionReport.selection, await adapter.listUpgrades(project, context.maximum))
		}

		// end a target the package manager would reject as too new before anything installs
		const [tooNewUpgrade] = inspectionReport.selection.selected
		if (adapter.tooNewReason && tooNewUpgrade) {
			const skippedUpgradeResult = skippedUpgrade(tooNewUpgrade, "minimum-release-age", adapter.tooNewReason)
			inspectionReport.upgrades.push({ ...skippedUpgradeResult, coverage: "skipped" })
			return inspectionReport
		}

		// Return the upgrade menu before allocating an installation or model budget.
		if (context.options.mode === "listUpgrades") {
			inspectionReport.selection.selected = []
			inspectionReport.selection.omitted = []
			return inspectionReport
		}
		modelInspection?.restoreUpgrades(inspectionReport)
		await modelInspection?.captureUsage(
			adapter,
			inspectionReport.selection.selected
				.filter((upgrade) => !modelInspection.reused.has(toUpgradeKey(upgrade)))
				.map((upgrade) => upgrade.dependency),
		)
		inspectionReport.baseline.install = await adapter.installBaseline()

		// capture installation evidence for baseline comparisons
		if (modelInspection) {
			modelInspection.baseInstall = adapter.lastObservation
			modelInspection.baseSize = await sizeBytes(adapter).catch(() => undefined)
		}
		if (inspectionReport.baseline.install.status === "passed") {
			inspectionReport.baseline.typecheck = await adapter.typecheck()
			inspectionReport.baseline.tests = await confirmBaselineTests(await adapter.test(), () => adapter.test())

			// retain baseline test coverage for independent patch checks
			if (modelInspection) {
				modelInspection.baseTests = adapter.lastObservation
				modelInspection.baselinePatchVerificationInputs = await readPatchVerificationInputs(adapter).catch(
					() => undefined,
				)
			}
		}

		// size later checks and the Inspection's window from the Baseline
		const targetEnd = context.finishBaseline(inspectionReport.baseline)
		if (modelInspection) {
			modelInspection.growWindow(context, targetEnd)
		} else {
			context.growWindow(targetEnd)
		}

		// Finish each upgrade and its optional adoption before starting the next.
		await inspectSelected({ context, adapter, inspectionReport, sandbox, modelInspection, previous })
	} catch (error) {
		const window = toSpentWindow(context, Boolean(modelInspection))
		preservePartialReport({ report: inspectionReport, error, activeUpgrade: context.upgradeId, window })
	} finally {
		// clear the upgrade identity before returning the partial report
		context.upgradeId = undefined
	}
	if (previous) {
		retainCompletedChecks(inspectionReport, previous)

		// Publish targets in upgrade menu order after an out-of-order retry.
		const order = new Map(inspectionReport.selection.selected.map((target, index) => [toUpgradeKey(target), index]))
		inspectionReport.upgrades.sort((a, b) => (order.get(toUpgradeKey(a)) ?? 0) - (order.get(toUpgradeKey(b)) ?? 0))
	}
	return inspectionReport
}

async function inspectSelected({
	context,
	adapter,
	inspectionReport,
	sandbox,
	modelInspection,
	previous,
}: {
	context: InspectionContext
	adapter: NodeAdapter
	inspectionReport: InspectionReport
	sandbox: Sandbox
	modelInspection?: ModelInspection
	previous?: InspectionReport
}): Promise<void> {
	// Require the original installation before running upgrade checks.
	const installPassed = inspectionReport.baseline.install.status === "passed"

	// Give untouched targets a turn before retrying the upgrade that lost the sandbox.
	const targets = inspectionReport.selection.selected
	const interrupted = previous?.interruptedUpgrade
	const work = targets.slice()
	const index = work.findIndex((target) => toUpgradeKey(target) === interrupted)
	if (index >= 0) {
		work.push(...work.splice(index, 1))
	}

	// Recover each target independently from its previous evidence.
	for (const upgrade of work) {
		context.upgradeId = toUpgradeKey(upgrade)

		// Link finished results from the same revision before running fresh checks.
		const completed = previous?.upgrades.find(
			(item) => item.dependency === upgrade.dependency && item.to === upgrade.to && !item.coverage,
		)
		const cached = modelInspection?.reused.get(context.upgradeId) ?? completed
		if (cached) {
			inspectionReport.upgrades.push(cached)
			continue
		}

		// Retain a selected upgrade even if its first check loses the sandbox.
		const report = skippedUpgrade(upgrade, "not-run")
		inspectionReport.upgrades.push(report)
		if (!installPassed) {
			report.coverage = "skipped"
			report.result = {
				status: "untested",
				reason: "baseline-unavailable",
				detail: "Health Code could not install the original dependencies before trying this upgrade.",
				evidence: [],
			}
			continue
		}

		// Compare each check with the evidence available on the original commit.
		await inspectUpgrade({
			adapter,
			report,
			baseline: inspectionReport.baseline,
			afterInstall: modelInspection ? () => modelInspection.captureInstallation(adapter, report) : undefined,
		})
		await modelInspection?.inspect(context, adapter, sandbox, inspectionReport, report)
	}
}

// the Inspection's limit, its value and how long it ran, once its own window is spent
function toSpentWindow(context: InspectionContext, hasModels: boolean): SpentWindow | undefined {
	if (Date.now() < context.end - context.cleanupMs) {
		return undefined
	}
	const limit = hasModels ? "inspectionTime" : "inspectionTimeWithoutModels"
	return { limit, valueMs: context.end - context.started, ranMs: Date.now() - context.started }
}
