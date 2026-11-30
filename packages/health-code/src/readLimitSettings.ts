import type { ModelRole } from "./agentContracts.ts"
import { InspectionError, type InspectionLimits } from "./contracts.ts"
import { builtInLimits, type LimitName, type LimitSetting, limitSettings } from "./limitSettings.ts"
import { toValueText } from "./toLimitText.ts"

type Environment = Readonly<Record<string, string | undefined>>

/**
 * Returns a limit, or its default when unset. Rejects a value that is not a number, below the limit's floor or
 * past its limit ceiling, with a message that names the option and the limit ceiling.
 */
export function toLimit(name: LimitName, value: number | undefined): number {
	return toCheckedLimit({ name, value, via: "option" })
}

type CheckedLimitOptions = {
	name: LimitName
	value: number | undefined

	// whether the rejection names the option or the setting
	via: "option" | "setting"
}

// return the value, or the default when unset
function toCheckedLimit({ name, value, via }: CheckedLimitOptions): number {
	const limit: LimitSetting = limitSettings[name]
	if (value === undefined) {
		return limit.defaultValue
	}

	// reject the value before any sandbox exists
	if (!Number.isFinite(value) || value < (limit.floor ?? 0) || value > limit.ceiling) {
		throw new InspectionError("invalid-limits", toRejection({ limit, via, value }))
	}
	return value
}

// name the option or setting and the range it accepts
function toRejection({ limit, via, value }: { limit: LimitSetting; via: "option" | "setting"; value: number }): string {
	const name = (via === "setting" ? limit.setting : limit.option) ?? limit.setting ?? limit.option ?? limit.label

	// reject a negative or unreadable dollar amount in the words a spending setting needs
	if (limit.unit === "usd" && !limit.floor && !(value >= 0)) {
		return `${name} must be zero or more dollars.`
	}
	const scale = via === "setting" ? (limit.settingScale ?? 1) : 1
	const range = `${(limit.floor ?? 0) / scale} to ${limit.ceiling / scale}`
	return `Set ${name} to a number from ${range}: the ${limit.label} limit is at most ${toValueText(limit, limit.ceiling)}.`
}

/**
 * Reads the named limits from the environment. An unset or blank setting gives undefined, so the caller's own
 * default applies.
 */
export function readLimitSettings<Name extends LimitName>(
	environment: Environment,
	names: readonly Name[],
): Partial<Record<Name, number>> {
	// read each named limit whose setting is set
	const values: Partial<Record<Name, number>> = {}
	for (const name of names) {
		const limit: LimitSetting = limitSettings[name]
		const text = limit.setting ? environment[limit.setting]?.trim() : undefined
		// convert the setting's unit into the limit's own unit
		if (text) {
			const value = toSettingNumber(text) * (limit.settingScale ?? 1)
			values[name] = toCheckedLimit({ name, value, via: "setting" })
		}
	}
	return values
}

/**
 * Reads the named limits from the environment, with each unset or blank setting at its default.
 */
export function readLimitValues<Name extends LimitName>(
	environment: Environment,
	names: readonly Name[],
): Record<Name, number> {
	const values = readLimitSettings(environment, names)
	return Object.fromEntries(names.map((name) => [name, values[name] ?? limitSettings[name].defaultValue])) as Record<
		Name,
		number
	>
}

// the limits a caller sets through the environment for an Inspection
const inspectionLimitNames = [
	"install",
	"typecheck",
	"tests",
	"repairTime",
	"adoptionTime",
	"inspectionTime",
	"inspectionCost",
	"repairCost",
	"adoptionCost",
	"jobTime",
	"workspaceReportSize",
] as const

/**
 * Reads the Inspection's time and cost, each check's limit, each Agent Attempt's limits and the workspace report limit
 * from the environment. An unset setting keeps the library's default.
 */
export function readInspectionLimits(environment: Environment): InspectionLimits & {
	agent: Record<"repair" | "featureAdoption", { maxDurationMs?: number; maxCostUsd?: number }>
} {
	const values = readLimitSettings(environment, inspectionLimitNames)
	const timeouts = { install: values.install, typecheck: values.typecheck, tests: values.tests }

	// cap the sized Inspection at the CI job's time less the CI abort margin
	const jobCeilingMs = values.jobTime === undefined ? undefined : toInspectionTimeInJob(values.jobTime)
	return {
		...(jobCeilingMs !== undefined && {
			sizedDurationMs: { ceilingMs: Math.min(jobCeilingMs, limitSettings.inspectionTime.ceiling) },
		}),
		maxDurationMs: values.inspectionTime,
		maxCostUsd: values.inspectionCost,
		maxWorkspaceReportBytes: values.workspaceReportSize,
		timeouts,
		agent: {
			repair: { maxDurationMs: values.repairTime, maxCostUsd: values.repairCost },
			featureAdoption: { maxDurationMs: values.adoptionTime, maxCostUsd: values.adoptionCost },
		},
	}
}

/**
 * Returns the time an Inspection gets inside a CI job: the job's time less the CI abort margin, or half of a short job.
 */
export function toInspectionTimeInJob(jobTimeMs: number): number {
	const margin = builtInLimits.abortMarginMs
	return Math.floor(jobTimeMs > 2 * margin ? jobTimeMs - margin : jobTimeMs / 2)
}

/**
 * Returns the Inspection's starting window and, unless the caller set its own time, the limit ceiling the Baseline may size
 * the window to.
 */
export function toInspectionWindow(
	limits: InspectionLimits | undefined,
	hasModels: boolean,
): { durationMs: number; sizedCeilingMs?: number } {
	const name = hasModels ? "inspectionTime" : "inspectionTimeWithoutModels"
	if (limits?.maxDurationMs !== undefined) {
		return { durationMs: toLimit(name, limits.maxDurationMs) }
	}

	// start at the default and let the Baseline grow the window to the lower limit ceiling
	const sizedCeilingMs = toLimit(name, limits?.sizedDurationMs?.ceilingMs ?? limitSettings[name].ceiling)
	return { durationMs: Math.min(toLimit(name, limits?.sizedDurationMs?.defaultMs), sizedCeilingMs), sizedCeilingMs }
}

/**
 * Describes one role's input token bound and its input and output prices in USD per million tokens.
 */
export type ModelLimits = { maxInputTokens: number; inputUsdPerMillion: number; outputUsdPerMillion: number }

// the defaults for a model the engine knows, and for any other model
const knownModels: Readonly<Record<string, ModelLimits>> = {
	"claude-opus-5-5": { maxInputTokens: 1_000_000, inputUsdPerMillion: 4, outputUsdPerMillion: 20 },
}
const otherModel: ModelLimits = { maxInputTokens: 200_000, inputUsdPerMillion: 10, outputUsdPerMillion: 50 }
const largestModelInputTokens = 1_000_000

// the setting prefix of each model role
const modelRoleSettingPrefixes: Record<ModelRole, string> = {
	releaseSummary: "SUMMARY",
	featureMatch: "MATCH",
	repair: "REPAIR",
	featureAdoption: "ADOPTION",
}

/**
 * Reads one role's input bound and prices: a `HEALTH_CODE_<ROLE>_` setting first, then the shared setting, then the
 * model's own default.
 */
export function readModelLimits(environment: Environment, role: ModelRole, modelId: string): ModelLimits {
	const defaults = knownModels[modelId] ?? otherModel
	const readRoleSetting = (name: string): string | undefined =>
		environment[`HEALTH_CODE_${modelRoleSettingPrefixes[role]}_${name}`]?.trim() ||
		environment[`HEALTH_CODE_${name}`]?.trim()

	// accept any price above zero
	const readPrice = (name: string, fallback: number): number => {
		const text = readRoleSetting(name)
		const value = text ? toSettingNumber(text) : fallback
		if (!(value > 0)) {
			throw new InspectionError(
				"invalid-model-settings",
				`Set HEALTH_CODE_${name} to the model's price in USD per million tokens.`,
			)
		}
		return value
	}

	// accept an input bound up to the model's own input tokens
	const boundText = readRoleSetting("MAX_INPUT_TOKENS")
	const modelInputTokens = knownModels[modelId]?.maxInputTokens ?? largestModelInputTokens
	const maxInputTokens = boundText ? toSettingNumber(boundText) : defaults.maxInputTokens
	if (!Number.isSafeInteger(maxInputTokens) || maxInputTokens <= 0 || maxInputTokens > modelInputTokens) {
		throw new InspectionError(
			"invalid-model-settings",
			`Set HEALTH_CODE_MAX_INPUT_TOKENS to a whole number of tokens up to ${modelInputTokens.toLocaleString("en-US")}.`,
		)
	}

	return {
		maxInputTokens,
		inputUsdPerMillion: readPrice("INPUT_USD_PER_MILLION", defaults.inputUsdPerMillion),
		outputUsdPerMillion: readPrice("OUTPUT_USD_PER_MILLION", defaults.outputUsdPerMillion),
	}
}

/**
 * Reads the repository sandbox's size from `HEALTH_CODE_SANDBOX_VCPUS` and `HEALTH_CODE_SANDBOX_MEMORY_GIB`, or its
 * default of 4 vCPUs and 16 GiB.
 */
export function readSandboxSize(environment: Environment): { vcpus: number; memoryMib: number } {
	const { sandboxVcpus, sandboxMemory } = readLimitValues(environment, ["sandboxVcpus", "sandboxMemory"])
	return { vcpus: sandboxVcpus, memoryMib: sandboxMemory * 1024 }
}

// parse a setting as a plain decimal number and reject anything else
function toSettingNumber(text: string): number {
	return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN
}
