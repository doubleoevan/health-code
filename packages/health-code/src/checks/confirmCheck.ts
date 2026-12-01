import { posix } from "node:path"
import { type CheckResult, type Evidence, InspectionError, type TestFailure } from "../contracts.ts"

const reasonDetails: Readonly<Record<string, string>> = {
	"not-run": "Skipped. This check did not run.",
	"no-tsconfig": "The project has no TypeScript configuration.",
	"missing-test-script": "The project has no test script.",
	"command-timeout": "The command reached its time limit.",
	"inspection-deadline": "The inspection reached its time limit.",
	"baseline-typecheck-unavailable": "Skipped. The original commit did not pass typechecking.",
	"baseline-unavailable": "The Baseline could not establish a comparison.",
	"installation-finding": "The installation attempted an unexpected connection or filesystem change.",
	"incomplete-observation": "Installation observation was incomplete.",
	"install-failed": "The upgrade could not be installed.",
	"confirmation-install-unavailable": "The confirmation install could not establish a usable checkout.",
	"confirmation-build-unavailable": "The confirmation build could not establish a comparable test environment.",
	"incomplete-test-report": "The test report is incomplete.",
	"invalid-test-report": "The test report could not be read.",
	"unidentified-test-failure": "The test command failed without identifying a failed test.",
	"opaque-baseline": "The Baseline test failure could not be attributed to a specific test.",
	"unconfirmed-failure": "The second attempt did not confirm the first failure.",
}
export function toUntestedResult(
	reason: string,
	evidence: Evidence[] = [],
): Extract<CheckResult, { status: "untested" }> {
	return { status: "untested", reason, detail: reasonDetails[reason] ?? reason, evidence }
}

/**
 * Describes the elapsed install time when the sandbox supplied a duration.
 */
export function toUpgradeInstallTimeout(durationMs?: number): string {
	const seconds = Math.round((durationMs ?? 0) / 1000)
	return seconds > 0
		? `The upgrade install timed out after ${seconds} ${seconds === 1 ? "second" : "seconds"}.`
		: "The upgrade install timed out."
}

function toTestFailureKey(test: TestFailure): string {
	return JSON.stringify([test.workspace, test.file, test.name ?? null])
}

// compare stable diagnostic text for failures without case identities
function toFailureSignature(result: CheckResult): string {
	const evidence = result.evidence[0]
	const output = (evidence?.stderr || evidence?.stdout || "").trim()
	const diagnostics = output
		.split("\n")
		.filter((line) => /error|failed/i.test(line))
		.join("\n")

	// strip elapsed times and log timestamps before comparing diagnostics
	const stable = (diagnostics || output).replace(/\d{4}-\d\d-\d\dT[\d_:.]+Z|\d+ms|\d+\.\d+s/g, "")
	return `${String(evidence?.exitCode)}:${stable}`
}
export async function confirmAgainstBaseline(
	first: CheckResult,
	baseline: CheckResult,
	retry: () => Promise<CheckResult>,
): Promise<CheckResult> {
	// propagate missing baseline evidence before comparing outcomes
	if (baseline.status === "untested") {
		return toUntestedResult(baseline.reason, first.evidence)
	}
	if (first.status !== "failed") {
		return first
	}

	// exclude the Baseline's failures by workspace and identity
	const compared = excludeBaselineFailures(first, baseline)
	if (compared.status === "passed") {
		return compared
	}

	// keep only failures the baseline does not have
	const baselineFailureKeys = toBaselineFailureKeys(baseline)
	const added = first.failingTests.filter((test) => !baselineFailureKeys.has(toTestFailureKey(test)))
	if (baseline.status === "failed" && (!first.failingTests.length || !baselineFailureKeys.size)) {
		return toUntestedResult("opaque-baseline", first.evidence)
	}

	// retry new failures before attributing them to the upgrade
	let second: CheckResult
	try {
		second = await retry()
	} catch (error) {
		if (!isDeadline(error)) {
			throw error
		}

		// retain unconfirmed failures when the retry reaches its deadline
		return {
			...toUntestedResult("inspection-deadline", first.evidence),
			attempts: [toAttempt(first)],
			unconfirmedTests: added,
			excluded: first.failingTests.filter((test) => baselineFailureKeys.has(toTestFailureKey(test))),
		}
	}
	return compareAttempts({ first, second, baselineFailureKeys, added })
}

/**
 * Runs failed Baseline tests once more and keeps as Baseline failures only the identified tests that fail in both runs.
 */
export async function confirmBaselineTests(
	first: CheckResult,
	retry: () => Promise<CheckResult>,
): Promise<CheckResult> {
	if (first.status !== "failed") {
		return first
	}

	// keep the first run when the second gives no comparable answer or either run names no test
	const second = await retry()
	const attempts = [first, second].map(toAttempt)
	const evidence = [...first.evidence, ...second.evidence]
	const hasUnnamedFailure = second.status === "failed" && (!first.failingTests.length || !second.failingTests.length)
	if (second.status === "untested" || hasUnnamedFailure) {
		return { ...first, evidence, attempts }
	}

	// count a test that fails in exactly one of the two runs as flaky
	const secondKeys = new Set(second.status === "failed" ? second.failingTests.map(toTestFailureKey) : [])
	const failingTests = first.failingTests.filter((test) => secondKeys.has(toTestFailureKey(test)))
	const repeatedKeys = new Set(failingTests.map(toTestFailureKey))
	const unconfirmedFailures = [
		...first.failingTests,
		...(second.status === "failed" ? second.failingTests : []),
	].filter((test) => !repeatedKeys.has(toTestFailureKey(test)))
	const unconfirmedTests = [...new Map(unconfirmedFailures.map((test) => [toTestFailureKey(test), test])).values()]

	// pass a Baseline whose failures were all flaky
	const rerunFields = { attempts, unconfirmedTests, ...(second.inventory && { inventory: second.inventory }) }
	return failingTests.length
		? { status: "failed", evidence, failingTests, ...rerunFields }
		: { status: "passed", evidence, ...rerunFields }
}

/**
 * Passes a check whose every failure also occurs in the Baseline.
 */
export function excludeBaselineFailures(check: CheckResult, baseline: CheckResult): CheckResult {
	// compare only checks whose failures are all identified
	const baselineFailureKeys = toBaselineFailureKeys(baseline)
	if (
		check.status !== "failed" ||
		!check.failingTests.length ||
		!check.failingTests.every((test) => baselineFailureKeys.has(toTestFailureKey(test)))
	) {
		return check
	}

	// retain the excluded failures beside the passing result
	return { status: "passed", evidence: check.evidence, excluded: check.failingTests }
}

/**
 * Names each failing test of a check by its path from the repository root and its name, up to 20 tests and 300
 * characters each, and marks those the Baseline also fails. The test reporter's command output gives only counts.
 */
export function toFailingTestLines(check: CheckResult, baseline: CheckResult): string {
	if (check.status !== "failed") {
		return ""
	}

	// label each test with its path from the repository root and mark the Baseline's own failures
	const baselineFailureKeys = toBaselineFailureKeys(baseline)
	const toLine = (test: TestFailure): string => {
		const label = `${posix.join(test.workspace, test.file)} ${test.name ?? ""}`.slice(0, 300).trimEnd()
		return `Failing test: ${label}${baselineFailureKeys.has(toTestFailureKey(test)) ? " (also fails in the Baseline)" : ""}`
	}

	// keep the list within 20 tests
	return check.failingTests.slice(0, 20).map(toLine).join("\n")
}

/**
 * Accepts a Baseline check that passed or identified each of its failures.
 */
export function isComparable(baseline: CheckResult): boolean {
	return baseline.status === "passed" || (baseline.status === "failed" && baseline.failingTests.length > 0)
}

function toBaselineFailureKeys(baseline: CheckResult): Set<string> {
	return new Set(baseline.status === "failed" ? baseline.failingTests.map(toTestFailureKey) : [])
}

type FailedCheck = Extract<CheckResult, { status: "failed" }>
function compareAttempts({
	first,
	second,
	baselineFailureKeys,
	added,
}: {
	first: FailedCheck
	second: CheckResult
	baselineFailureKeys: Set<string>
	added: TestFailure[]
}): CheckResult {
	// combine evidence and distinguish excluded baseline failures
	const evidence = [...first.evidence, ...second.evidence]
	const attempts = [first, second].map(toAttempt)
	const excluded = first.failingTests.filter((test) => baselineFailureKeys.has(toTestFailureKey(test)))
	const observed = { attempts, excluded }

	// keep the check untested when the rerun gave no comparable answer
	if (second.status === "untested") {
		return { ...toUntestedResult(second.reason, evidence), ...observed, unconfirmedTests: added }
	}

	// attribute only the new failures the rerun repeats
	const secondFailures = second.status === "failed" ? second.failingTests : []
	const repeated = new Set(secondFailures.map(toTestFailureKey))
	const failingTests = added.filter((test) => repeated.has(toTestFailureKey(test)))
	if (failingTests.length || (second.status === "failed" && repeatedOpaqueFailure(first, second))) {
		return {
			status: "failed",
			evidence,
			failingTests,
			...observed,
			unconfirmedTests: added.filter((test) => !repeated.has(toTestFailureKey(test))),
		}
	}

	// pass when the rerun passed or named failures that repeat none of the new ones, keeping each failure seen once as unconfirmed
	const isNamedRerun = second.status === "passed" || secondFailures.length > 0
	if (added.length && isNamedRerun) {
		const seenOnce = [...added, ...secondFailures.filter((test) => !baselineFailureKeys.has(toTestFailureKey(test)))]
		const unconfirmedTests = [...new Map(seenOnce.map((test) => [toTestFailureKey(test), test])).values()]
		return { status: "passed", evidence, ...observed, unconfirmedTests }
	}
	return { ...toUntestedResult("unconfirmed-failure", evidence), ...observed, unconfirmedTests: added }
}

function isDeadline(error: unknown): boolean {
	return error instanceof InspectionError && error.code === "deadline"
}

function repeatedOpaqueFailure(
	first: Extract<CheckResult, { status: "failed" }>,
	second: Extract<CheckResult, { status: "failed" }>,
): boolean {
	return (
		!first.failingTests.length &&
		!second.failingTests.length &&
		toFailureSignature(first) === toFailureSignature(second)
	)
}

function toAttempt(result: CheckResult): NonNullable<CheckResult["attempts"]>[number] {
	return { status: result.status, failingTests: result.status === "failed" ? result.failingTests : [] }
}
