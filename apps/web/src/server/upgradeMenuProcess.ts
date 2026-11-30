import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { InspectionError, listUpgrades } from "health-code"
import { toBudgetedRequest, upgradeMenuFailedMessage } from "./buildUpgradeMenu.ts"
import { GithubReadCache, toObjectCachingRequest } from "./cacheGithubReads.ts"

type ListUpgradesOptions = Parameters<typeof listUpgrades>[0] & { githubCachePath?: string; maxGithubRequests: number }

// ask the kernel to end this process before the server when the container runs out of memory
try {
	writeFileSync("/proc/self/oom_score_adj", "1000")
} catch {
	// only linux has the setting
}

// build one upgrade menu per message and report its events, its result or its typed failure
process.on(
	"message",
	async ({ githubCachePath, maxGithubRequests, ...options }: ListUpgradesOptions): Promise<void> => {
		// count GitHub requests past the cache, and read trees and blobs through the site's cache when it shares one
		const budget = toBudgetedRequest({ request: fetch, maxGithubRequests })
		const cache = githubCachePath ? new GithubReadCache(new Database(githubCachePath)) : undefined
		try {
			const upgradeMenu = await listUpgrades({
				...options,
				signal: budget.signal,
				request: cache ? toObjectCachingRequest(cache, budget.request) : budget.request,
				onEvent: (event): void => {
					process.send?.({ kind: "event", event })
				},
			})
			process.send?.({ kind: "upgradeMenu", upgradeMenu })
		} catch (error) {
			// report a spent budget, and keep an unexpected error's text inside this process
			const reason = budget.signal.aborted ? budget.signal.reason : error
			const failure =
				reason instanceof InspectionError
					? { code: reason.code, message: reason.message, retryAt: reason.retryAt }
					: { code: "menu-failed", message: upgradeMenuFailedMessage }
			process.send?.({ kind: "failure", ...failure })
		} finally {
			// keep the shared cache under its size after this build's writes. a failed prune leaves it to the next writer
			try {
				cache?.prune()
			} catch {
				// leave the prune to the next writer
			}
		}
	},
)
