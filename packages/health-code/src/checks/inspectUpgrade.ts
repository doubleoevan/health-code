import type { Baseline, CheckResult, EcosystemAdapter, Observation, UpgradeReport } from "../contracts.ts"
import { confirmAgainstBaseline, excludeBaselineFailures, isComparable, toUntestedResult } from "./confirmCheck.ts"

function getInstallVerificationIssue(observation: Observation): string | undefined {
	if (observation.findings.length) {
		return "installation-finding"
	}
	return observation.complete ? undefined : "incomplete-observation"
}

/**
 * Compares the upgrade install and repeated checks against the Baseline.
 */
export async function inspectUpgrade({
	adapter,
	report,
	baseline,
	afterInstall,
}: {
	adapter: EcosystemAdapter
	report: UpgradeReport
	baseline: Baseline
	afterInstall?: () => Promise<void>
}): Promise<void> {
	// Preserve independently comparable checks when the original build is unavailable.
	if (adapter.project?.typecheck !== "none" && !isComparable(baseline.typecheck)) {
		report.coverage = "partial"
		report.typecheck = toUntestedResult("baseline-typecheck-unavailable")
	}

	// start each installation check from the inspected project
	await adapter.resetProject()
	const initialInstall = await adapter.bumpDependency(report)
	report.install = initialInstall.check
	report.observation = initialInstall.observation
	if (!getInstallVerificationIssue(report.observation)) {
		report.install = await confirmAgainstBaseline(initialInstall.check, baseline.install, async () => {
			// recreate the upgrade to confirm a failing install
			await adapter.resetProject()
			const confirmationInstall = await adapter.bumpDependency(report)
			report.observation = confirmationInstall.observation
			return confirmationInstall.check
		})
	}

	// Stop on an observed finding and keep a missing observation inconclusive.
	const reason = getInstallVerificationIssue(report.observation)
	if (reason || report.install.status !== "passed") {
		report.result = reason ? toUntestedResult(reason, report.install.evidence) : report.install
		report.tests = report.typecheck = toUntestedResult(reason ?? "install-failed")

		// Run the available checks when the install succeeded without an observed finding.
		if (reason === "incomplete-observation" && report.install.status === "passed") {
			await runAvailableUpgradeChecks(adapter, { baseline, report })
		}
		return
	}

	// capture installed evidence before comparing test and typecheck results
	await afterInstall?.()
	if (!(await checkStages(adapter, report, baseline))) {
		return
	}
	const applicable = [
		report.install,
		...(adapter.project?.typecheck === "none" ? [] : [report.typecheck]),
		report.tests,
	]
	report.result = applicable.find((r) => r.status === "failed") ??
		applicable.find((r) => r.status === "untested") ?? {
			status: "passed",
			evidence: applicable.flatMap((r) => r.evidence),
		}
}

async function runAvailableUpgradeChecks(
	adapter: EcosystemAdapter,
	{ baseline, report }: { baseline: Baseline; report: UpgradeReport },
): Promise<void> {
	// Keep diagnostic results under the locked policy, and publish no attribution or patches.
	report.coverage = "partial"
	if (isComparable(baseline.typecheck)) {
		report.typecheck = excludeBaselineFailures(await adapter.typecheck(), baseline.typecheck)
	} else {
		report.typecheck = toUntestedResult(
			adapter.project?.typecheck === "none" ? "no-tsconfig" : "baseline-typecheck-unavailable",
		)
	}
	report.tests = await adapter.test()
}

async function checkStages(adapter: EcosystemAdapter, report: UpgradeReport, baseline: Baseline): Promise<boolean> {
	for (const stage of ["typecheck", "tests"] as const) {
		// Continue with independent tests when the original TypeScript build failed.
		if (stage === "typecheck" && report.coverage === "partial") {
			continue
		}

		// run and confirm each applicable check against the baseline
		const firstCheck = stage === "tests" ? await adapter.test() : await adapter.typecheck()
		report[stage] = firstCheck
		report[stage] = await confirmAgainstBaseline(firstCheck, baseline[stage], () =>
			repeatCheck({ adapter, report, stage, baseline }),
		)
		const checked = report[stage]
		const interrupted =
			checked.status === "untested" &&
			["inspection-deadline", "confirmation-install-unavailable"].includes(checked.reason)

		// retain the observation or deadline reason that stopped the stage
		const reason = getInstallVerificationIssue(report.observation) ?? (interrupted ? checked.reason : undefined)
		if (reason) {
			report.result = toUntestedResult(reason, checked.evidence)
			if (stage === "typecheck") {
				report.tests = toUntestedResult(reason)
			}

			// stop before running another stage after a blocking finding
			return false
		}
	}
	return true
}

async function repeatCheck({
	adapter,
	report,
	stage,
	baseline,
}: {
	adapter: EcosystemAdapter
	report: UpgradeReport
	stage: "typecheck" | "tests"
	baseline: Baseline
}): Promise<CheckResult> {
	// reinstall the upgrade on a freshly restored project
	await adapter.resetProject()
	const install = await adapter.bumpDependency(report)
	report.observation = install.observation
	report.install.evidence = [...report.install.evidence, ...install.check.evidence]
	if (install.check.status !== "passed" || getInstallVerificationIssue(install.observation)) {
		return toUntestedResult("confirmation-install-unavailable", install.check.evidence)
	}

	// rerun the failed stage with its build prerequisites
	if (stage === "typecheck") {
		return adapter.typecheck()
	}
	if (isComparable(baseline.typecheck)) {
		const typecheck = excludeBaselineFailures(await adapter.typecheck(), baseline.typecheck)

		// preserve a missing confirmation build as untested
		if (typecheck.status !== "passed") {
			return toUntestedResult("confirmation-build-unavailable", typecheck.evidence)
		}
	}
	return adapter.test()
}
