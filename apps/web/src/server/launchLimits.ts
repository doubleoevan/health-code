import { isDeepStrictEqual } from "node:util"
import { limitSettings, readLimitValues } from "health-code"
import { readConfiguration } from "./readConfiguration.ts"
export type LaunchLimits = {
	dailyVisitorInspections: number
	concurrency: number
	dailyMicros: number
	maxSizeKiB: number
	maxUpgrades: number

	// Per-inspection and per-attempt USD ceilings.
	maxCostUsd: number
	repairUsd: number
	adoptionUsd: number

	// the daily fresh menus per visitor, the builds running at once and the GitHub requests kept for paid inspections
	dailyVisitorUpgradeMenus: number
	upgradeMenuConcurrency: number
	githubQuotaFloor: number

	// the largest registry response an upgrade menu build parses and the memory its process may hold
	maxUpgradeMenuResponseMiB: number
	maxUpgradeMenuMemoryMiB: number
}

// the response and memory limits of an upgrade menu build when the settings hold none
export const defaultMaxUpgradeMenuResponseMiB = limitSettings.siteMenuResponseSize.defaultValue
export const defaultMaxUpgradeMenuMemoryMiB = limitSettings.siteMenuMemory.defaultValue

// the site's spend and size limits, each read with its default and limit ceiling
const siteLimitNames = [
	"siteDailyCost",
	"siteRepositorySize",
	"siteInspectionCost",
	"siteRepairCost",
	"siteAdoptionCost",
	"siteMenuResponseSize",
	"siteMenuMemory",
] as const

// the settings a refreshed limits snapshot must hold. the others take their defaults when it leaves them out
export const requiredLimitSettings = [
	"DAILY_DEMO_LIMIT",
	"CONCURRENCY",
	"DAILY_COST_USD",
	"MAX_REPO_MIB",
	"MAX_UPGRADES",
	"MAX_COST_USD",
	"REPAIR_COST_USD",
	"ADOPTION_COST_USD",
].map((name) => `HEALTH_CODE_${name}`)

export function toLaunchLimits(environment: Record<string, string | undefined>): LaunchLimits {
	function number(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
		// Interpret only explicit finite nonnegative values.
		const raw = environment[`HEALTH_CODE_${name}`]
		const parsed = raw === undefined ? fallback : Number(raw)
		if (raw?.trim() === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > maximum) {
			throw new Error(`Invalid launch limit: ${name}`)
		}
		return parsed
	}

	// Validate the complete replacement before exposing it to admission.
	const site = readLimitValues(environment, siteLimitNames)
	const limits = {
		dailyVisitorInspections: number("DAILY_DEMO_LIMIT", 10),
		concurrency: number("CONCURRENCY", 2),
		dailyMicros: Math.floor(site.siteDailyCost * 1e6),
		maxSizeKiB: site.siteRepositorySize * 1024,
		maxUpgrades: number("MAX_UPGRADES", 2, 5),
		maxCostUsd: site.siteInspectionCost,
		repairUsd: site.siteRepairCost,
		adoptionUsd: site.siteAdoptionCost,
		dailyVisitorUpgradeMenus: number("DAILY_MENU_LIMIT", 30),
		upgradeMenuConcurrency: number("MENU_CONCURRENCY", 1, 8),
		githubQuotaFloor: number("GITHUB_QUOTA_FLOOR", 500),
		maxUpgradeMenuResponseMiB: site.siteMenuResponseSize,
		maxUpgradeMenuMemoryMiB: site.siteMenuMemory,
	}
	for (const count of [
		limits.dailyVisitorInspections,
		limits.concurrency,
		limits.maxSizeKiB,
		limits.maxUpgrades,
		limits.dailyMicros,
		limits.dailyVisitorUpgradeMenus,
		limits.upgradeMenuConcurrency,
		limits.githubQuotaFloor,
	]) {
		if (!Number.isSafeInteger(count)) {
			throw new Error("Invalid integral launch limit")
		}
	}
	return limits
}

export class LaunchSettings {
	current: LaunchLimits
	private refreshed: number
	constructor(
		environment: NodeJS.ProcessEnv,
		private readonly token?: string,
		private readonly request: (...args: Parameters<typeof fetch>) => Promise<Response> = fetch,
	) {
		this.current = toLaunchLimits(environment)
		this.refreshed = token ? 0 : Date.now()
	}

	// Permit a short outage after a successful limits refresh.
	get available(): boolean {
		return !this.token || Date.now() - this.refreshed < 180000
	}

	// Expose the last accepted refresh time to the operator.
	get updated(): string | null {
		return this.refreshed ? new Date(this.refreshed).toISOString() : null
	}
	async refresh(): Promise<void> {
		if (!this.token) {
			return
		}

		// Read only the dedicated limits configuration using its read-only token.
		const values = await readConfiguration(this.token, this.request)

		// Require the entire limits snapshot before replacing the last accepted configuration.
		if (!requiredLimitSettings.every((name) => Object.hasOwn(values, name))) {
			throw new Error("Incomplete limits configuration")
		}

		const next = toLaunchLimits(values)
		if (!isDeepStrictEqual(next, this.current)) {
			this.current = next
		}
		this.refreshed = Date.now()
	}
}
