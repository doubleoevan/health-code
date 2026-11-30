// the time and size units every limit is written in
export const second = 1000
export const minute = 60 * second
export const hour = 60 * minute
export const mebibyte = 1024 * 1024

/**
 * Describes one limit: its default, its hard limit ceiling, its lowest value and the option or setting that sets it.
 */
export type LimitSetting = {
	label: string
	unit: "time" | "usd" | "count" | "bytes" | "mib" | "gib" | "vcpus"
	defaultValue: number
	ceiling: number
	floor?: number

	// the library option, the environment setting and how many of the limit's units one setting unit holds
	option?: string
	setting?: string
	settingScale?: number
}
type SettingNames = Pick<LimitSetting, "option" | "setting" | "settingScale">

// the option paths of each Agent Attempt role, the names of a cost limit and the names of a site limit
const repair = "limits.agent.repair"
const adoption = "limits.agent.featureAdoption"
function toCostNames(option: string | undefined, name: string): SettingNames {
	return { option, setting: `HEALTH_CODE_${name}_COST_USD` }
}
function toSiteSettingNames(name: string, settingScale = 1): SettingNames {
	return { setting: `HEALTH_CODE_${name}`, settingScale }
}

// build a time limit whose setting, when it has one, is in minutes
function toTimeLimit(limit: Omit<LimitSetting, "unit" | "settingScale">): LimitSetting {
	return { ...limit, unit: "time", settingScale: minute }
}

/**
 * Holds every time, spend and size limit a caller can set, each default and limit ceiling once. Times are milliseconds.
 */
export const limitSettings = {
	// the setup, detection, registry and GitHub limits
	setup: toTimeLimit({ label: "setup", defaultValue: 20 * minute, ceiling: hour, option: "limits.timeouts.setup" }),
	detect: toTimeLimit({
		label: "detection",
		defaultValue: 10 * minute,
		ceiling: 30 * minute,
		option: "limits.timeouts.detect",
	}),
	registry: toTimeLimit({
		label: "registry",
		defaultValue: 10 * minute,
		ceiling: 30 * minute,
		option: "limits.timeouts.registry",
	}),
	github: toTimeLimit({
		label: "GitHub reads",
		defaultValue: 5 * minute,
		ceiling: 15 * minute,
		option: "limits.timeouts.github",
	}),

	// the Baseline's checks. later checks are sized from them
	install: toTimeLimit({
		label: "install",
		defaultValue: 45 * minute,
		ceiling: 3 * hour,
		option: "limits.timeouts.install",
		setting: "HEALTH_CODE_INSTALL_MINUTES",
	}),
	typecheck: toTimeLimit({
		label: "typecheck",
		defaultValue: 30 * minute,
		ceiling: 3 * hour,
		option: "limits.timeouts.typecheck",
		setting: "HEALTH_CODE_TYPECHECK_MINUTES",
	}),
	tests: toTimeLimit({
		label: "tests",
		defaultValue: hour,
		ceiling: 3 * hour,
		option: "limits.timeouts.tests",
		setting: "HEALTH_CODE_TESTS_MINUTES",
	}),

	// the Agent Attempts and the Inspection
	repairTime: toTimeLimit({
		label: "repair attempt time",
		defaultValue: 90 * minute,
		ceiling: 4 * hour,
		option: `${repair}.maxDurationMs`,
		setting: "HEALTH_CODE_REPAIR_MINUTES",
	}),
	adoptionTime: toTimeLimit({
		label: "adoption attempt time",
		defaultValue: 45 * minute,
		ceiling: 2 * hour,
		option: `${adoption}.maxDurationMs`,
		setting: "HEALTH_CODE_ADOPTION_MINUTES",
	}),
	repairTurns: {
		label: "repair attempt turn",
		unit: "count",
		defaultValue: 40,
		ceiling: 40,
		option: `${repair}.maxTurns`,
	},
	adoptionTurns: {
		label: "adoption attempt turn",
		unit: "count",
		defaultValue: 25,
		ceiling: 25,
		option: `${adoption}.maxTurns`,
	},
	inspectionTime: toTimeLimit({
		label: "inspection time",
		defaultValue: 4 * hour,
		ceiling: 6 * hour,
		option: "limits.maxDurationMs",
		setting: "HEALTH_CODE_MAX_MINUTES",
	}),
	inspectionTimeWithoutModels: toTimeLimit({
		label: "inspection time",
		defaultValue: 2 * hour,
		ceiling: 6 * hour,
		option: "limits.maxDurationMs",
		setting: "HEALTH_CODE_MAX_MINUTES",
	}),
	upgradeMenuTime: toTimeLimit({
		label: "upgrade menu time",
		defaultValue: 10 * minute,
		ceiling: 30 * minute,
		option: "limits.maxDurationMs",
	}),

	// the CI job, its wait step and the weekly cost cap
	jobTime: toTimeLimit({
		label: "job time",
		defaultValue: 270 * minute,
		ceiling: 350 * minute,
		setting: "HEALTH_CODE_TIMEOUT_MINUTES",
	}),
	waitTime: toTimeLimit({
		label: "wait time",
		defaultValue: 270 * minute,
		ceiling: 350 * minute,
		setting: "HEALTH_CODE_WAIT_MINUTES",
	}),
	weeklyCostCap: {
		label: "weekly cost cap",
		unit: "usd",
		defaultValue: 150,
		ceiling: 5000,
		setting: "HEALTH_CODE_WEEKLY_CAP_USD",
	},

	// the spend of the Inspection and each Agent Attempt
	inspectionCost: {
		label: "inspection cost",
		unit: "usd",
		defaultValue: 60,
		ceiling: 500,
		...toCostNames("limits.maxCostUsd", "MAX"),
	},
	inspectionCostWithoutModels: {
		label: "inspection cost",
		unit: "usd",
		defaultValue: 5,
		ceiling: 50,
		...toCostNames("limits.maxCostUsd", "MAX"),
	},
	repairCost: {
		label: "repair attempt cost",
		unit: "usd",
		defaultValue: 25,
		ceiling: 150,
		...toCostNames(`${repair}.maxCostUsd`, "REPAIR"),
	},
	adoptionCost: {
		label: "adoption attempt cost",
		unit: "usd",
		defaultValue: 10,
		ceiling: 50,
		...toCostNames(`${adoption}.maxCostUsd`, "ADOPTION"),
	},

	// the site's own Inspection, spend and upgrade menu limits
	siteInspectionTime: {
		...toTimeLimit({ label: "inspection time", defaultValue: 2 * hour, ceiling: 4 * hour }),
		...toSiteSettingNames("MAX_DURATION_MS", 1),
	},
	siteInspectionCost: {
		label: "inspection cost",
		unit: "usd",
		defaultValue: 25,
		ceiling: 100,
		...toCostNames(undefined, "MAX"),
	},
	siteRepairCost: {
		label: "repair attempt cost",
		unit: "usd",
		defaultValue: 10,
		ceiling: 50,
		...toCostNames(undefined, "REPAIR"),
	},
	siteAdoptionCost: {
		label: "adoption attempt cost",
		unit: "usd",
		defaultValue: 5,
		ceiling: 25,
		...toCostNames(undefined, "ADOPTION"),
	},
	siteDailyCost: {
		label: "daily cost budget",
		unit: "usd",
		defaultValue: 50,
		ceiling: 1000,
		...toCostNames(undefined, "DAILY"),
	},
	siteUpgradeMenuTime: {
		...toTimeLimit({ label: "upgrade menu time", defaultValue: 3 * minute, ceiling: 30 * minute }),
		...toSiteSettingNames("MENU_SECONDS", second),
	},
	siteRepositorySize: {
		label: "repository size",
		unit: "mib",
		defaultValue: 1024,
		ceiling: 4096,
		...toSiteSettingNames("MAX_REPO_MIB"),
	},
	siteMenuResponseSize: {
		label: "registry response",
		unit: "mib",
		defaultValue: 64,
		ceiling: 256,
		...toSiteSettingNames("MAX_MENU_RESPONSE_MIB"),
	},
	siteMenuMemory: {
		label: "upgrade menu memory",
		unit: "mib",
		defaultValue: 1280,
		ceiling: 4096,
		...toSiteSettingNames("MAX_MENU_MEMORY_MIB"),
	},

	// the repository sandbox
	sandboxVcpus: {
		label: "sandbox vCPU",
		unit: "vcpus",
		defaultValue: 4,
		ceiling: 16,
		floor: 2,
		setting: "HEALTH_CODE_SANDBOX_VCPUS",
	},
	sandboxMemory: {
		label: "sandbox memory",
		unit: "gib",
		defaultValue: 16,
		ceiling: 64,
		floor: 4,
		setting: "HEALTH_CODE_SANDBOX_MEMORY_GIB",
	},

	// the repository files the upgrade menu reads through GitHub
	workspaces: {
		label: "workspace",
		unit: "count",
		defaultValue: 2000,
		ceiling: 10_000,
		option: "limits.maxWorkspaces",
	},
	manifestSize: {
		label: "manifest size",
		unit: "bytes",
		defaultValue: 4 * mebibyte,
		ceiling: 16 * mebibyte,
		option: "limits.maxManifestBytes",
	},
	lockfileSize: {
		label: "lockfile size",
		unit: "bytes",
		defaultValue: 128 * mebibyte,
		ceiling: 512 * mebibyte,
		option: "limits.maxLockfileBytes",
	},
	totalSize: {
		label: "repository files size",
		unit: "bytes",
		defaultValue: 256 * mebibyte,
		ceiling: 1024 * mebibyte,
		option: "limits.maxTotalBytes",
	},

	// the registry responses the upgrade menu reads and the Patch an Agent Attempt exports
	registryResponseSize: {
		label: "registry response",
		unit: "bytes",
		defaultValue: 128 * mebibyte,
		ceiling: 256 * mebibyte,
		option: "limits.maxRegistryResponseBytes",
	},
	patchSize: {
		label: "patch size",
		unit: "bytes",
		defaultValue: 16 * mebibyte,
		ceiling: 64 * mebibyte,
		option: "limits.maxPatchBytes",
	},

	// the report each workspace test runner writes. the limit ceiling is the whole 256 MiB test capture filesystem
	workspaceReportSize: {
		label: "workspace report",
		unit: "bytes",
		defaultValue: 64 * mebibyte,
		ceiling: 256 * mebibyte,
		floor: mebibyte,
		option: "limits.maxWorkspaceReportBytes",
		setting: "HEALTH_CODE_WORKSPACE_REPORT_MIB",
		settingScale: mebibyte,
	},
} satisfies Record<string, LimitSetting>

export type LimitName = keyof typeof limitSettings

/**
 * Holds the limits sized from the Baseline and the bounds no caller sets.
 */
export const builtInLimits = {
	// the Baseline-sized floors of later checks, the factors that size checks and the Inspection, and the CI abort margin
	baselineSizedFloorMs: { install: 15 * minute, typecheck: 10 * minute, tests: 20 * minute },
	checkScale: 5,
	inspectionScale: 8,
	abortMarginMs: 20 * minute,

	// the output tokens of an agent turn and a caller reply
	agentReplyTokens: 32_000,
	callerReplyTokens: 8192,

	// the time of each host model call, agent connection, agent call and process, model probe, credential session and
	// GitHub request
	hostModelCallMs: 5 * minute,
	agentConnectMs: 30 * second,
	agentCallMs: 10 * minute,
	agentProcessMs: 10.5 * minute,
	modelProbeMs: 10 * second,
	credentialSessionMs: 5 * minute,
	githubRequestMs: 30 * second,

	// the wait for a registry response's headers, and the abbreviated response's own bound
	registrySummaryHeadersMs: 8 * second,
	registryDatedHeadersMs: 20 * second,
	registrySummaryBytes: 96 * mebibyte,

	// the time of each release notes lookup, git command, Guest read and installation observer
	releaseNotesMs: minute,
	gitCommandMs: 10 * minute,
	guestReadMs: minute,
	observerMs: 5 * minute,

	// the provider's status and policy calls, the wait for its gateway to enforce a policy, its client requests and each
	// startup reconcile request
	controlCallMs: 10 * second,
	policyWaitMs: minute,
	providerClientMs: 30 * second,
	reconcileRequestMs: 15 * second,

	// a sandbox's close and the time kept for it, its open, delete, teardown and recovery, and event delivery
	sandboxCloseMs: 30 * second,
	closeReserveMs: 15 * second,
	sandboxOpenMs: minute,
	sandboxDeleteMs: minute,
	teardownMs: minute,
	recoveryMs: 2 * minute,
	eventDeliveryMs: 10 * second,

	// the account setup's own time and its one paid probe
	setupMs: 2 * minute,
	setupCostUsd: 15,

	// the repository files the site's upgrade menu reads, below the library's defaults
	siteFiles: { maxWorkspaces: 1000, maxLockfileBytes: 32 * mebibyte, maxTotalBytes: 48 * mebibyte },

	// the largest file an Agent Attempt's edit reads or writes
	maxEditBytes: mebibyte,
} as const
