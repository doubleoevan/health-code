import assert from "node:assert/strict"
import { test } from "node:test"
import { createAnthropic } from "@ai-sdk/anthropic"
import type { ModelRoute } from "../src/agentContracts.ts"
import { AttemptTimeoutError, InspectionContext } from "../src/collectEvents.ts"
import type { Baseline, CheckResult, InspectionLimits } from "../src/contracts.ts"
import { createFakeSandboxProvider, inspectRepository, readInspectionLimits } from "../src/index.ts"
import { ModelInspection } from "../src/inspection/inspectModels.ts"
import { LimitReachedError, toLimitReachedText } from "../src/limitReached.ts"
import { toAttemptLimitError } from "../src/patches/toAttemptLimitError.ts"
import { fixtureCommit, fixtureUrl } from "./providerContract.ts"
import { provider, scripts } from "./replayProjectChecks.ts"

const minute = 60_000
const hour = 60 * minute

// build a passed Baseline whose steps took the given times
function toBaseline({
	install = 0,
	typecheck = 0,
	tests = [0],
}: {
	install?: number
	typecheck?: number
	tests?: number[]
}): Baseline {
	const check = (durations: number[]): CheckResult => ({
		status: "passed",
		evidence: durations.map((durationMs) => ({
			stdout: "",
			stderr: "",
			exitCode: 0,
			durationMs,
			stdoutTruncated: false,
			stderrTruncated: false,
		})),
	})
	return { install: check([install]), typecheck: check([typecheck]), tests: check(tests) }
}

// open a context on the default settings, with models unless the test says otherwise
function toContext(limits?: InspectionLimits, hasModels = true): InspectionContext {
	const sandboxProvider = createFakeSandboxProvider({ commit: fixtureCommit, commands: [] })
	return new InspectionContext({ repositoryUrl: fixtureUrl, sandboxProvider, limits }, undefined, { hasModels })
}

// size the context from a Baseline and return its window in minutes
function toWindowMinutes(context: InspectionContext, baseline: Baseline): number {
	context.growWindow(context.finishBaseline(baseline))
	return Math.round((context.end - context.started) / minute)
}

// run one upgrade whose Baseline tests took `baselineTestsMs`, and return the time each tests run was given
async function toTestsTimeouts(baselineTestsMs: number): Promise<number[]> {
	const entries = scripts().map((entry, index) =>
		index === 4 ? { ...entry, result: { ...entry.result, durationMs: baselineTestsMs } } : entry,
	)
	const replayProvider = provider(entries)
	const timeouts: number[] = []
	await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider: {
			...replayProvider,
			executeCommand: async (sandbox, command) => {
				if (command.argv[2] === "tests") {
					timeouts.push(command.timeoutMs)
				}
				return replayProvider.executeCommand(sandbox, command)
			},
		},
		limits: { maxUpgrades: 1 },
	})
	return timeouts
}

test("a 40 second Baseline tests step gives each later tests run the 20 minute floor", async () => {
	const [baseline, upgrade] = await toTestsTimeouts(40_000)
	assert.equal(baseline, 60 * minute)
	assert.ok(upgrade !== undefined && upgrade <= 20 * minute && upgrade > 20 * minute - 5000)
})

test("a 12 minute Baseline tests step gives each later tests run 60 minutes", async () => {
	const [, upgrade] = await toTestsTimeouts(12 * minute)
	assert.ok(upgrade !== undefined && upgrade <= 60 * minute && upgrade > 60 * minute - 5000)
})

test("a check inside an attempt with one minute left keeps its Baseline-sized limit", () => {
	const context = toContext()
	context.finishBaseline(toBaseline({ install: minute, typecheck: 30_000, tests: [100_000] }))
	context.attemptEnd = Date.now() + minute

	// size the check from the Baseline, and leave the attempt's own work its minute
	assert.ok(context.operation("tests").timeoutMs > 20 * minute - 1000)
	assert.ok(context.operation("setup").timeoutMs <= minute)

	// give the Final patch check two runs of the sized install with its observer, typecheck and tests
	assert.equal(context.finalCheckWindowMs(), 2 * (15 * minute + 5 * minute + 10 * minute + 20 * minute))
})

test("a check inside an attempt starts only when the attempt has the Baseline step's time left", async () => {
	const context = toContext()
	context.finishBaseline(toBaseline({ install: minute, typecheck: 30_000, tests: [10 * minute] }))
	let runCount = 0
	const runTests = (): Promise<void> => context.step("tests", "tests", async () => void runCount++)

	// reject the tests with five minutes of a 90-minute attempt left. the Baseline tests took ten
	context.attemptStarted = Date.now() - 85 * minute
	context.attemptEnd = Date.now() + 5 * minute
	const rejection = await runTests().then(
		() => assert.fail("expected the attempt to end"),
		(error: unknown) => error,
	)
	assert.ok(rejection instanceof AttemptTimeoutError)
	assert.equal(runCount, 0)

	// end the attempt with its own reason, and name its time limit and the setting that raises it
	const limitError = toAttemptLimitError({ error: rejection, context, role: "repair" })
	assert.ok(limitError instanceof LimitReachedError)
	assert.equal(limitError.message, "No verified repair within the attempt limits")
	assert.deepEqual([limitError.limitReached.limit, limitError.limitReached.valueMs], ["repairTime", 90 * minute])
	assert.match(
		toLimitReachedText(limitError.limitReached),
		/reached its 90-minute limit\. Raise HEALTH_CODE_REPAIR_MINUTES/,
	)

	// name feature adoption in its own attempt's reason
	const adoption = toAttemptLimitError({ error: rejection, context, role: "featureAdoption" })
	assert.ok(adoption instanceof LimitReachedError)
	assert.deepEqual(
		[adoption.message, adoption.limitReached.limit],
		["No verified feature adoption within the attempt limits", "adoptionTime"],
	)

	// run them with eleven minutes left, and outside an attempt
	context.attemptEnd = Date.now() + 11 * minute
	await runTests()
	context.attemptEnd = undefined
	await runTests()
	assert.equal(runCount, 2)
})

test("a caller's own check limit stays unscaled after the Baseline", () => {
	const context = toContext({ timeouts: { tests: 5 * minute } })
	context.finishBaseline(toBaseline({ tests: [12 * minute] }))
	assert.ok(context.operation("tests").timeoutMs <= 5 * minute)
})

test("the Inspection's window grows to eight times a slow Baseline, under its limit ceilings", () => {
	// keep the default after a fast Baseline, and grow it after a slow one
	assert.equal(toWindowMinutes(toContext(), toBaseline({ install: 2 * minute, tests: [3 * minute] })), 240)
	const slow = toBaseline({ install: 10 * minute, typecheck: 5 * minute, tests: [12 * minute, 13 * minute] })
	assert.equal(toWindowMinutes(toContext(), slow), 320)

	// stop at the hard limit ceiling and at the CI job's time less the CI abort margin
	assert.equal(toWindowMinutes(toContext(), toBaseline({ tests: [60 * minute] })), 360)
	const job = readInspectionLimits({ HEALTH_CODE_TIMEOUT_MINUTES: "270" })
	assert.equal(toWindowMinutes(toContext(job), toBaseline({ tests: [45 * minute] })), 250)

	// keep a caller's own Inspection time, and size an Inspection without models from its own default
	assert.equal(toWindowMinutes(toContext({ maxDurationMs: 30 * minute }), toBaseline({ tests: [10 * minute] })), 30)
	assert.equal(toWindowMinutes(toContext(undefined, false), toBaseline({ tests: [20 * minute] })), 160)
})

test("the Inspection's window grows only as far as the cost limit pays for", () => {
	const sandboxProvider = createFakeSandboxProvider({ commit: fixtureCommit, commands: [] })
	sandboxProvider.estimateMaxCost = (durationMs) => (durationMs / hour) * 10
	const limits = { maxCostUsd: 50 }
	const context = new InspectionContext({ repositoryUrl: fixtureUrl, sandboxProvider, limits }, undefined, {
		hasModels: true,
	})
	assert.equal(toWindowMinutes(context, toBaseline({ tests: [45 * minute] })), 300)
})

test("a repair attempt runs past four hours after a 40 minute Baseline, with the longer runtime reserved", () => {
	const sandboxProvider = createFakeSandboxProvider({ commit: fixtureCommit, commands: [] })
	sandboxProvider.estimateMaxCost = (durationMs) => (durationMs / hour) * 0.5
	const route: ModelRoute = {
		protocol: "anthropic",
		modelId: "fixture",
		baseUrl: "https://model.example/v1",
		credential: { name: "model", header: "x-api-key", valueTemplate: `\${credential}` },
	}
	const pricing = { maxInputTokens: 2048, inputUsdPerMillion: 2, outputUsdPerMillion: 4 }
	const host = { model: createAnthropic({ apiKey: "fixture" })("fixture"), pricing }
	const models = {
		releaseSummary: host,
		featureMatch: host,
		repair: { ...route, pricing },
		featureAdoption: { ...route, pricing },
	}
	const modelInspection = new ModelInspection({ repositoryUrl: fixtureUrl, sandboxProvider, models })
	const context = new InspectionContext({ repositoryUrl: fixtureUrl, sandboxProvider }, undefined, { hasModels: true })
	modelInspection.ledger.end = context.end - context.cleanupMs

	// meter the repository runtime reserved to the four hour end
	const quote = (durationMs: number): number => sandboxProvider.estimateMaxCost(durationMs)
	modelInspection.meter.start("repository", "fixture", quote, quote(context.end - Date.now() + context.cleanupMs))
	const before = modelInspection.ledger.remainingMicros
	modelInspection.growWindow(
		context,
		context.finishBaseline(toBaseline({ install: 10 * minute, tests: [30 * minute] })),
	)

	// let a repair attempt that starts near four hours run on the grown window, and report it
	assert.equal(Math.round((context.end - context.started) / minute), 320)
	assert.ok(modelInspection.ledger.end > context.started + 5 * hour)
	assert.equal(modelInspection.limits.maxDurationMs, context.end - context.started)

	// reserve the extra 80 minutes of sandbox time before any later model request
	const extraMicros = before - modelInspection.ledger.remainingMicros
	assert.ok(Math.abs(extraMicros - (80 / 60) * 0.5 * 1e6) < 1000, String(extraMicros))
})

test("a monorepo with a one-minute install and two-minute tests, and three times the old limits, fit the default settings", async () => {
	const { builtInLimits, limitSettings } = await import("../src/limitSettings.ts")
	const { toInspectionWindow } = await import("../src/readLimitSettings.ts")
	const { toBaselineSizedLimit } = await import("../src/sizeFromBaseline.ts")
	const second = 1000

	// fit one Baseline, one confirmed failure, one repair that lands on its first candidate and the Final patch check
	const fits = (steps: { install: number; typecheck: number; tests: number }): boolean => {
		const baselineMs = steps.install + steps.typecheck + 2 * steps.tests
		const isEachStepUnderItsLimits = (["install", "typecheck", "tests"] as const).every(
			(stage) =>
				steps[stage] < limitSettings[stage].defaultValue && steps[stage] < toBaselineSizedLimit(stage, steps[stage]),
		)

		// fit three Baseline-sized runs and one candidate inside the window the Baseline sizes
		const candidateMs = steps.install + steps.typecheck + steps.tests
		const { durationMs, sizedCeilingMs = durationMs } = toInspectionWindow(undefined, true)
		const windowMs = Math.min(sizedCeilingMs, Math.max(durationMs, builtInLimits.inspectionScale * baselineMs))

		// require every step under its limits and the repair under its own time
		return (
			isEachStepUnderItsLimits &&
			candidateMs < limitSettings.repairTime.defaultValue &&
			3 * baselineMs + candidateMs <= windowMs
		)
	}

	// fit a monorepo with a one-minute install and two-minute tests, then three times the old 10, 2 and 10 minute limits
	assert.equal(fits({ install: 61 * second, typecheck: 30 * second, tests: 100 * second }), true)
	assert.equal(fits({ install: 30 * minute, typecheck: 6 * minute, tests: 30 * minute }), true)
})
