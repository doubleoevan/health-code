import assert from "node:assert/strict"
import { test } from "node:test"
import { InspectionError, inspectRepository, SandboxUnavailableError } from "../src/index.ts"
import { fixtureUrl } from "./providerContract.ts"
import { provider, scripts } from "./replayProjectChecks.ts"

test("an upgrade install timeout names the check and reports its recorded duration", async () => {
	const entries = scripts()
	entries[6]!.result = { exitCode: 124, timedOut: true, durationMs: 180000 }
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider: provider(entries),
		limits: { maxUpgrades: 1 },
	})

	// The upgrade deadline is independent of the successful baseline installation.
	const install = inspection.upgrades[0]?.install
	assert.equal(inspection.baseline.install.status, "passed")
	assert.ok(install?.status === "untested")
	assert.equal(install.detail, "The upgrade install timed out after 180 seconds.")
	assert.equal(install.limitReached, undefined)
})

test("an upgrade install that used its whole limit names the limit, its running time and its setting", async () => {
	const entries = scripts()
	entries[6]!.result = { exitCode: 124, timedOut: true, durationMs: 15 * 60_000 }
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider: provider(entries),
		limits: { maxUpgrades: 1 },
	})

	// record the limit on the check and leave the Upgrade untested
	const upgrade = inspection.upgrades[0]
	assert.ok(upgrade?.install.status === "untested")
	assert.equal(
		upgrade.install.detail,
		"The install ran 15 minutes and reached its 15-minute limit. Raise HEALTH_CODE_INSTALL_MINUTES or limits.timeouts.install to give it more.",
	)
	assert.equal(upgrade.install.limitReached?.limit, "install")
	assert.equal(upgrade.result.status, "untested")
})

test("the Inspection's limit ending the Baseline install names the limit, the install's time and the setting", async () => {
	// hold the Baseline install past the Inspection's window
	const sandboxProvider = toSlowProvider((action, runCount) => action === "install" && runCount === 1)
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider,
		limits: { maxDurationMs: 2000 },
	})

	// name the Inspection's limit in the stop reason and keep the install untested
	assert.match(
		inspection.stoppedReason ?? "",
		/^The install ran \d+ seconds? when the inspection reached its 2-second limit\. Raise HEALTH_CODE_MAX_MINUTES or limits\.maxDurationMs to give it more\.$/,
	)
	assert.equal(inspection.limitReached?.limit, "inspectionTimeWithoutModels")
	assert.equal(inspection.limitReached?.valueMs, 2000)
	assert.equal(inspection.limitReached?.step, "install")
	assert.equal(inspection.baseline.install.status, "untested")
})

test("a Baseline install past its check limit is untested and names the step instead of ending the inspection", async () => {
	// finish the Baseline install after its one-second limit
	const sandboxProvider = toSlowProvider((action, runCount) => action === "install" && runCount === 1)
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider,
		limits: { maxUpgrades: 1, timeouts: { install: 1000 } },
	})

	// record the timeout on the install and keep the inspection's own deadline out of the report
	const install = inspection.baseline.install
	assert.ok(install.status === "untested")
	assert.equal(install.reason, "command-timeout")
	assert.equal(
		install.detail,
		"The install ran 1 second and reached its 1-second limit. Raise HEALTH_CODE_INSTALL_MINUTES or limits.timeouts.install to give it more.",
	)
	assert.deepEqual(install.limitReached, {
		limit: "install",
		valueMs: 1000,
		ranMs: 1000,
		setting: "HEALTH_CODE_INSTALL_MINUTES",
		option: "limits.timeouts.install",
	})
	assert.equal(inspection.stoppedReason, undefined)
	assert.ok(!inspection.selection.skipped.includes("inspection-deadline"))
})

test("an upgrade's tests past their check limit are untested and the inspection finishes", async () => {
	// finish the upgrade's test run after its one-second limit
	const sandboxProvider = toSlowProvider((action, runCount) => action === "tests" && runCount === 2)
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider,
		limits: { maxUpgrades: 1, timeouts: { tests: 1000 } },
	})

	// keep the Baseline and the upgrade's install, and record the timed-out tests on the upgrade alone
	const tests = inspection.upgrades[0]?.tests
	assert.equal(inspection.baseline.tests.status, "passed")
	assert.equal(inspection.upgrades[0]?.install.status, "passed")
	assert.ok(tests?.status === "untested")
	assert.equal(
		tests.detail,
		"The tests ran 1 second and reached their 1-second limit. Raise HEALTH_CODE_TESTS_MINUTES or limits.timeouts.tests to give them more.",
	)
	assert.equal(inspection.stoppedReason, undefined)

	// leave the Upgrade untested, never failed
	assert.equal(inspection.upgrades[0]?.result.status, "untested")
})

test("a Baseline typecheck past its check limit frees the sandbox before the tests run", async () => {
	// finish the Baseline typecheck after its one-second limit. the upgrade then skips its own typecheck
	const entries = scripts()
	entries.splice(7, 1)
	const sandboxProvider = toSlowProvider((action, runCount) => action === "typecheck" && runCount === 1, entries)
	const inspection = await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider,
		limits: { maxUpgrades: 1, timeouts: { typecheck: 1000 } },
	})

	// record the timed-out typecheck and run the tests once the sandbox is free
	const typecheck = inspection.baseline.typecheck
	assert.ok(typecheck.status === "untested")
	assert.equal(
		typecheck.detail,
		"The typecheck ran 1 second and reached its 1-second limit. Raise HEALTH_CODE_TYPECHECK_MINUTES or limits.timeouts.typecheck to give it more.",
	)
	assert.equal(inspection.baseline.tests.status, "passed")
	assert.equal(inspection.upgrades[0]?.tests.status, "passed")
	assert.equal(inspection.stoppedReason, undefined)
})

test("a sandbox lost during a timed-out step starts recovery instead of recording a command timeout", async () => {
	// lose the sandbox after the Baseline typecheck passes its one-second limit, and stop at the next command
	const replayProvider = provider(scripts())
	const actions: string[] = []
	const sandboxProvider = {
		...replayProvider,
		executeCommand: async (...args: Parameters<typeof replayProvider.executeCommand>) => {
			// record each action and stop at the first command after the lost sandbox
			const action = String(args[1].argv[2])
			actions.push(action)
			if (actions.includes("typecheck") && action !== "typecheck") {
				throw new InspectionError("fixture-command", "Recovery started")
			}

			// replay the command, then lose the sandbox late on the typecheck
			const commandResult = await replayProvider.executeCommand(...args)
			if (action !== "typecheck") {
				return commandResult
			}
			await new Promise((resolve) => setTimeout(resolve, 1500))
			throw new SandboxUnavailableError("unavailable")
		},
	}
	await assert.rejects(
		inspectRepository({
			repositoryUrl: fixtureUrl,
			sandboxProvider,
			limits: { maxUpgrades: 1, timeouts: { typecheck: 1000 } },
		}),
	)

	// expect a new Baseline setup instead of the tests that follow a recorded timeout
	assert.equal(actions[actions.indexOf("typecheck") + 1], "declared-package-manager")
})

// replay the recorded commands, finish one command late and refuse a command while another runs, as a sandbox does
function toSlowProvider(
	isSlow: (action: string, runCount: number) => boolean,
	entries = scripts(),
): ReturnType<typeof provider> {
	const replayProvider = provider(entries)
	const runCounts = new Map<string, number>()
	let activeCommandCount = 0
	return {
		...replayProvider,
		executeCommand: async (...args: Parameters<typeof replayProvider.executeCommand>) => {
			if (activeCommandCount) {
				throw new InspectionError("sandbox-busy", "Repository command is active")
			}

			// count runs of each action
			const action = String(args[1].argv[2])
			const runCount = (runCounts.get(action) ?? 0) + 1
			runCounts.set(action, runCount)

			// hold the command slot while the command runs, and the slow one past its limit
			activeCommandCount++
			try {
				// replay the recorded result
				const commandResult = await replayProvider.executeCommand(...args)
				if (!isSlow(action, runCount)) {
					return commandResult
				}

				// stop the slow command at its own limit, as the runtime does
				const { timeoutMs } = args[1]
				await new Promise((resolve) => setTimeout(resolve, Math.min(1500, timeoutMs)))
				return timeoutMs < 1500
					? { ...commandResult, exitCode: 124, timedOut: true, durationMs: timeoutMs }
					: commandResult
			} finally {
				activeCommandCount--
			}
		},
	}
}
