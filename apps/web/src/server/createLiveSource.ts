import {
	createHostModel,
	createSandboxProvider,
	type InspectionOptionsV2,
	type InspectionReportV2,
	inspectRepository,
	limitSettings,
	readLimitSettings,
	readLimitValues,
	readModelRoutes,
	readSandboxSize,
	readUpgradeFeatures,
	reconcileSandboxes,
} from "health-code"
import { buildUpgradeMenuInProcess } from "./buildUpgradeMenu.ts"
import type { GithubReadCache } from "./cacheGithubReads.ts"
import type { InspectionSource } from "./inspectionSource.ts"

import { createRepositoryLookup } from "./verifyRepository.ts"

// the site's Inspection and upgrade menu limits, each read with its default and limit ceiling
const siteLimitNames = [
	"siteInspectionTime",
	"siteInspectionCost",
	"siteRepairCost",
	"siteAdoptionCost",
	"siteUpgradeMenuTime",
] as const

function toInspectionLimit(value: string | undefined, fallback: number): number {
	const parsed = value === undefined ? fallback : Number(value)
	if (value?.trim() === "" || !Number.isFinite(parsed) || parsed < 0) {
		throw new Error("Expected a nonnegative inspection limit")
	}
	return parsed
}

export function isReplayEnabled(environment: NodeJS.ProcessEnv): boolean {
	const replay = environment.HEALTH_CODE_REPLAY === "1"
	if (replay && environment.NODE_ENV === "production") {
		throw new Error("Replay is available only in development and tests")
	}
	return replay
}

export function createLiveSource(
	environment: NodeJS.ProcessEnv,
	{
		inspect = inspectRepository,
		githubReads,
	}: {
		inspect?: (options: InspectionOptionsV2) => Promise<InspectionReportV2>
		githubReads?: GithubReadCache
	} = {},
): InspectionSource<{ report: InspectionReportV2 }> {
	// require live credentials and a deployment namespace before accepting work
	const token = environment.RUNTA_TOKEN
	const key = environment.MODEL_API_KEY
	const deployment = environment.HEALTH_CODE_DEPLOYMENT
	if (!deployment || !token || !key) {
		throw new Error("Configure HEALTH_CODE_DEPLOYMENT, RUNTA_TOKEN and MODEL_API_KEY before starting the live site")
	}

	// bind each role to the configured models and stored credential
	const { releaseSummary, featureMatch, repair, featureAdoption } = readModelRoutes(environment)
	const models = {
		releaseSummary: { model: createHostModel(releaseSummary, key), pricing: releaseSummary.pricing },
		featureMatch: { model: createHostModel(featureMatch, key), pricing: featureMatch.pricing },
		repair,
		featureAdoption,
	}

	// create the sandbox provider at the configured size
	const sandboxProvider = createSandboxProvider({ deployment, token, ...readSandboxSize(environment) })

	// read the site, check and workspace report limits. the Baseline can extend the inspection limit up to its limit ceiling
	const site = readLimitValues(environment, siteLimitNames)
	const checks = readLimitSettings(environment, [
		"install",
		"typecheck",
		"tests",
		"repairTime",
		"adoptionTime",
		"workspaceReportSize",
	])
	const sizedDurationMs = { defaultMs: site.siteInspectionTime, ceilingMs: limitSettings.siteInspectionTime.ceiling }
	const limits = {
		maxUpgrades: toInspectionLimit(environment.HEALTH_CODE_MAX_UPGRADES, 2),
		sizedDurationMs,
		maxCostUsd: site.siteInspectionCost,
		timeouts: { install: checks.install, typecheck: checks.typecheck, tests: checks.tests },
		maxWorkspaceReportBytes: checks.workspaceReportSize,
		agent: {
			repair: { maxCostUsd: site.siteRepairCost, maxDurationMs: checks.repairTime },
			featureAdoption: { maxCostUsd: site.siteAdoptionCost, maxDurationMs: checks.adoptionTime },
		},
	}
	if (!Number.isSafeInteger(limits.maxUpgrades)) {
		throw new Error("Expected a whole-number upgrade limit")
	}

	// require a GitHub token in production. the server builds upgrade menus from GitHub
	const githubToken = environment.GITHUB_TOKEN
	if (environment.NODE_ENV === "production" && !githubToken) {
		throw new Error("Configure GITHUB_TOKEN before starting the live site")
	}

	// bind github lookup and sandbox recovery to the hosted deployment
	const firstSeen = new Map<string, number>()
	return {
		...createRepositoryLookup({ token: githubToken, cache: githubReads }),
		features: (upgrade) => readUpgradeFeatures(upgrade, { githubToken }),
		upgradeMenu: (repositoryUrl, { onEvent, ...upgradeMenuOptions }) =>
			buildUpgradeMenuInProcess({
				request: {
					repositoryUrl,
					githubToken,
					maxDurationMs: site.siteUpgradeMenuTime,
					githubCachePath: toCachePath(githubReads),
					...upgradeMenuOptions,
				},
				onEvent,
			}),
		upgradeMenuDurationMs: site.siteUpgradeMenuTime,
		maxDurationMs: sizedDurationMs.ceilingMs,
		estimateMaxCost: (durationMs) => sandboxProvider.estimateMaxCost(durationMs),
		async recover(options): Promise<number> {
			await reconcileSandboxes({ deployment, token, liveInspectionIds: new Set(), firstSeen, ...options })
			return firstSeen.size
		},
		async inspect(
			repositoryUrl,
			onEvent,
			{ revision, settings, signal, reuseUpgrade, mode, upgrade, onUsage } = {},
		): Promise<{ report: InspectionReportV2 }> {
			const report = await inspect({
				repositoryUrl,
				sandboxProvider,
				githubToken,
				signal,
				revision,
				reuseUpgrade,
				mode,
				upgrade,
				limits: settings
					? {
							...limits,
							maxUpgrades: settings.maxUpgrades,
							maxCostUsd: settings.maxCostUsd,
							agent: {
								repair: { ...limits.agent.repair, maxCostUsd: settings.repairUsd },
								featureAdoption: { ...limits.agent.featureAdoption, maxCostUsd: settings.adoptionUsd },
							},
						}
					: limits,
				onEvent,
				onUsage,
				models,
			})
			return { report }
		},
	}
}

// share the cache's database file with the upgrade menu process. an in-memory database stays in this process
function toCachePath(cache: GithubReadCache | undefined): string | undefined {
	const path = cache?.database.filename
	return path && path !== ":memory:" ? path : undefined
}
