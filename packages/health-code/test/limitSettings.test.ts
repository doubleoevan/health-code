import assert from "node:assert/strict"
import { test } from "node:test"
import { inspectRepository } from "../src/index.ts"
import { type LimitName, type LimitSetting, limitSettings, mebibyte } from "../src/limitSettings.ts"
import { readInspectionLimits, readLimitSettings, readModelLimits, toLimit } from "../src/readLimitSettings.ts"
import { toLimitText } from "../src/toLimitText.ts"
import { fixtureUrl } from "./providerContract.ts"
import { provider, scripts } from "./replayProjectChecks.ts"

test("every limit has its default under its limit ceiling, accepts its floor and rejects a value past the limit ceiling", () => {
	for (const [name, limitSetting] of Object.entries(limitSettings) as [LimitName, LimitSetting][]) {
		assert.ok(limitSetting.defaultValue <= limitSetting.ceiling, name)
		assert.equal(toLimit(name, undefined), limitSetting.defaultValue, name)
		assert.equal(toLimit(name, limitSetting.ceiling), limitSetting.ceiling, name)

		// accept zero as zero, except where a floor applies
		if (limitSetting.floor === undefined) {
			assert.equal(toLimit(name, 0), 0, name)
		} else {
			assert.throws(() => toLimit(name, limitSetting.floor ? limitSetting.floor - 1 : -1), /at most/, name)
		}

		// name the option or setting and the limit ceiling for a value past it, a negative value and no number
		const isDollars = limitSetting.unit === "usd" && !limitSetting.floor
		for (const value of [limitSetting.ceiling + 1, -1, Number.NaN]) {
			// expect the dollar wording only for a spending limit's value below its limit ceiling
			const expected =
				isDollars && !(value > limitSetting.ceiling)
					? "must be zero or more dollars"
					: `the ${limitSetting.label} limit is at most`
			assert.throws(() => toLimit(name, value), new RegExp(expected), name)
		}
	}
})

test("a setting past its limit ceiling names the setting and the limit ceiling before any sandbox", () => {
	assert.throws(
		() => readLimitSettings({ HEALTH_CODE_TESTS_MINUTES: "600" }, ["tests"]),
		/^InspectionError: Set HEALTH_CODE_TESTS_MINUTES to a number from 0 to 180: the tests limit is at most 3 hours\.$/,
	)
	assert.throws(
		() => readLimitSettings({ HEALTH_CODE_MAX_COST_USD: "ten" }, ["inspectionCost"]),
		/HEALTH_CODE_MAX_COST_USD/,
	)
	assert.throws(() => readLimitSettings({ HEALTH_CODE_SANDBOX_VCPUS: "1" }, ["sandboxVcpus"]), /from 2 to 16/)
	assert.throws(
		() => readLimitSettings({ HEALTH_CODE_WEEKLY_CAP_USD: "-5" }, ["weeklyCostCap"]),
		/^InspectionError: HEALTH_CODE_WEEKLY_CAP_USD must be zero or more dollars\.$/,
	)

	// convert each setting's unit and leave an unset or blank setting to its default
	const settings = readLimitSettings(
		{ HEALTH_CODE_TESTS_MINUTES: "20", HEALTH_CODE_MENU_SECONDS: "90", HEALTH_CODE_MAX_COST_USD: " " },
		["tests", "siteUpgradeMenuTime", "inspectionCost", "install"],
	)
	assert.deepEqual(settings, { tests: 1_200_000, siteUpgradeMenuTime: 90_000 })
	assert.deepEqual(readLimitSettings({ HEALTH_CODE_MAX_COST_USD: "0" }, ["inspectionCost"]), { inspectionCost: 0 })
})

test("each limit reads in customer copy", () => {
	assert.equal(toLimitText("tests", 20 * 60_000), "20 minutes")
	assert.equal(toLimitText("inspectionTime", 4 * 3_600_000), "4 hours")
	assert.equal(toLimitText("inspectionCost", 60), "$60")
	assert.equal(toLimitText("sandboxMemory", 16), "16 GiB")
})

test("each model role has its own input bound and prices", () => {
	assert.deepEqual(readModelLimits({}, "repair", "claude-opus-5-5"), {
		maxInputTokens: 1_000_000,
		inputUsdPerMillion: 4,
		outputUsdPerMillion: 20,
	})
	assert.deepEqual(readModelLimits({}, "releaseSummary", "other-model"), {
		maxInputTokens: 200_000,
		inputUsdPerMillion: 10,
		outputUsdPerMillion: 50,
	})

	// apply a role's own setting before the shared one
	const environment = { HEALTH_CODE_REPAIR_MAX_INPUT_TOKENS: "150000", HEALTH_CODE_MAX_INPUT_TOKENS: "120000" }
	assert.equal(readModelLimits(environment, "repair", "claude-opus-5-5").maxInputTokens, 150_000)
	assert.equal(readModelLimits(environment, "featureAdoption", "claude-opus-5-5").maxInputTokens, 120_000)

	// reject a bound past the model's window and a price of zero
	assert.throws(
		() => readModelLimits({ HEALTH_CODE_MAX_INPUT_TOKENS: "2000000" }, "repair", "claude-opus-5-5"),
		/1,000,000/,
	)
	assert.throws(() => readModelLimits({ HEALTH_CODE_MATCH_INPUT_USD_PER_MILLION: "0" }, "featureMatch", "x"), /price/)
})

test("HEALTH_CODE_WORKSPACE_REPORT_MIB reaches the Guest's test command", async () => {
	// read 128 MiB from the setting, and name the setting and its range past the limit ceiling
	const limits = readInspectionLimits({ HEALTH_CODE_WORKSPACE_REPORT_MIB: "128" })
	assert.equal(limits.maxWorkspaceReportBytes, 128 * mebibyte)
	assert.throws(
		() => readInspectionLimits({ HEALTH_CODE_WORKSPACE_REPORT_MIB: "512" }),
		/^InspectionError: Set HEALTH_CODE_WORKSPACE_REPORT_MIB to a number from 1 to 256: the workspace report limit/,
	)

	// record each test command, and replay it without the limit
	const replayProvider = provider(scripts())
	const testArguments: string[][] = []
	await inspectRepository({
		repositoryUrl: fixtureUrl,
		sandboxProvider: {
			...replayProvider,
			executeCommand: async (sandbox, command) => {
				if (command.argv[2] !== "tests") {
					return replayProvider.executeCommand(sandbox, command)
				}
				testArguments.push(command.argv.slice(3))
				const argv = command.argv.filter((argument) => !argument.startsWith("--workspace-report-bytes="))
				return replayProvider.executeCommand(sandbox, { ...command, argv })
			},
		},
		limits: { ...limits, maxUpgrades: 1 },
	})

	// pass the raised limit to every test run
	assert.ok(testArguments.length > 0)
	for (const args of testArguments) {
		assert.deepEqual(args, [`--workspace-report-bytes=${128 * mebibyte}`])
	}
})
