import { z } from "zod"
import type { CheckResult, CommandResult } from "../contracts.ts"
import { toUntestedResult } from "./confirmCheck.ts"

// the Guest's reading of the runner's structured report
const testReport = z.object({
	complete: z.boolean(),
	granularity: z.enum(["case", "exit"]),
	failures: z.array(z.object({ file: z.string(), workspace: z.string(), name: z.string().optional() })),
})

/**
 * Reconciles a test check with the runner's structured report, and keeps incomplete test evidence when the reporter
 * failed.
 */
export function toTestCheck(options: {
	result: CheckResult
	reportResult: CommandResult
	includeTestInventory?: boolean
}): CheckResult {
	const { result, reportResult, includeTestInventory } = options

	// keep the evidence untested when the report command failed or its output was cut
	if (reportResult.exitCode || reportResult.stdoutTruncated) {
		return toUntestedResult("incomplete-test-report", result.evidence)
	}
	try {
		// validate the runner's reported coverage
		const report = testReport.parse(JSON.parse(reportResult.stdout))
		if (!report.complete) {
			return toUntestedResult("incomplete-test-report", result.evidence)
		}
		if (includeTestInventory && report.granularity === "exit") {
			result.inventoryUnavailable = "Test command reports only an exit status"
		}

		// retain named failures and flag unexplained failing exits
		if (report.failures.length) {
			return { status: "failed", evidence: result.evidence, failingTests: report.failures }
		}
		if (result.status === "failed" && report.granularity === "case") {
			return toUntestedResult("unidentified-test-failure", result.evidence)
		}
		return result
	} catch {
		// classify malformed reports as untested
		return toUntestedResult("invalid-test-report", result.evidence)
	}
}
