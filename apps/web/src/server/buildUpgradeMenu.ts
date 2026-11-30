import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { builtInLimits, explainedErrorCodes, InspectionError, limitSettings, type UpgradeMenu } from "health-code"
import type { SiteEvent } from "../report.ts"
import { defaultMaxUpgradeMenuMemoryMiB, defaultMaxUpgradeMenuResponseMiB } from "./launchLimits.ts"
import { toRateLimitMessage } from "./recordAdmissions.ts"

const mebibyte = 1024 * 1024

// the limits for an upgrade menu the site builds
const upgradeMenuLimits = { ...builtInLimits.siteFiles, registryConcurrency: 4 }

// the most GitHub requests one build sends. it reads the commit, visibility and tree, then each manifest and configuration file
export const maxUpgradeMenuRequests = 10 + upgradeMenuLimits.maxWorkspaces

// the share of the GitHub requests left above the floor that one build may spend, and the fewest a build starts with
const upgradeMenuQuotaShare = 0.25
export const minUpgradeMenuRequests = 25

// the failure code of a build that spent its GitHub requests
export const githubBudgetCode = "github-budget"

// what the site tells a visitor about an upgrade menu it could not build
export const upgradeMenuFailedMessage = "The upgrade menu could not be built."
export const upgradeMenuUnavailableMessage = "The upgrade menu is unavailable."
export const upgradeMenuRetryMessage = "Click New features to try again."
const tookTooLongMessage = "The upgrade menu took too long to build."

// one upgrade menu to build, with the limits the operator set
type UpgradeMenuRequest = {
	repositoryUrl: string
	revision?: string
	githubToken?: string
	githubCachePath?: string
	maxGithubRequests?: number

	// the operator's response, memory and time limits
	maxRegistryResponseMiB?: number
	maxMemoryMiB?: number
	maxDurationMs?: number
}

// the messages the build process sends back. each event comes first, then the upgrade menu or a typed failure
type ProcessMessage =
	| { kind: "event"; event: SiteEvent }
	| { kind: "upgradeMenu"; upgradeMenu: UpgradeMenu }
	| { kind: "failure"; code: string; message: string; retryAt?: string }

type BuildUpgradeMenuOptions = {
	request: UpgradeMenuRequest
	onEvent: (event: SiteEvent) => void
	entryPath?: string
	timeoutMs?: number
}

const defaultEntryPath = fileURLToPath(new URL("./upgradeMenuProcess.ts", import.meta.url))
const terminationGraceMs = 5000
// read the count from the kernel four times a second. another system asks ps, so check it once a second
const memoryCheckMs = process.platform === "linux" ? 250 : 1000

/**
 * Builds an upgrade menu in its own process and ends the process at its time or memory limit.
 */
export function buildUpgradeMenuInProcess({
	request,
	onEvent,
	entryPath = defaultEntryPath,
	timeoutMs,
}: BuildUpgradeMenuOptions): Promise<UpgradeMenu> {
	const { promise, resolve, reject } = Promise.withResolvers<UpgradeMenu>()
	const {
		maxRegistryResponseMiB = defaultMaxUpgradeMenuResponseMiB,
		maxMemoryMiB = defaultMaxUpgradeMenuMemoryMiB,
		maxDurationMs = limitSettings.siteUpgradeMenuTime.defaultValue,
		maxGithubRequests = maxUpgradeMenuRequests,
		...listUpgradesOptions
	} = request
	const maxMemoryBytes = maxMemoryMiB * mebibyte

	// start the build with no secret but the token in its request, and tell its collector the memory it has
	const child = Bun.spawn([process.execPath, entryPath], {
		env: { BUN_JSC_forceRAMSize: String(maxMemoryBytes) },
		stdio: ["ignore", "ignore", "ignore"],
		serialization: "json",
		ipc(message: ProcessMessage): void {
			if (message.kind === "upgradeMenu") {
				resolve(message.upgradeMenu)
			} else if (message.kind === "failure") {
				reject(Object.assign(new InspectionError(message.code, message.message), { retryAt: message.retryAt }))
			} else {
				// end the build when its event cannot be saved
				try {
					onEvent(message.event)
				} catch (error) {
					reject(error)
				}
			}
		},

		// end the build when the process cannot start or exits without an answer
		onExit: (): void => reject(new InspectionError("menu-failed", upgradeMenuFailedMessage)),
	})

	// reject the build at its time limit. a parser that never returns would hold the process
	const timer = setTimeout(
		() => reject(new InspectionError("deadline", tookTooLongMessage)),
		timeoutMs ?? maxDurationMs + terminationGraceMs,
	)

	// answer a build past its memory limit as a repository the upgrade menu cannot read
	const memoryCheck = setInterval(() => {
		if (readResidentBytes(child.pid) > maxMemoryBytes) {
			settleOverMemory({ request, maxMemoryMiB, resolve, reject })
		}
	}, memoryCheckMs)

	// send the request with the site limits and its upgrade menu request budget
	const limits = toUpgradeMenuLimits({ maxDurationMs, maxRegistryResponseMiB })
	child.send({ ...listUpgradesOptions, maxGithubRequests, limits })

	// end the process and free its memory however the build ended
	return promise.finally(() => {
		clearTimeout(timer)
		clearInterval(memoryCheck)
		child.kill("SIGKILL")
	})
}

/**
 * Returns the limits for an upgrade menu the site builds, with the operator's time and registry response limits.
 */
export function toUpgradeMenuLimits({
	maxDurationMs,
	maxRegistryResponseMiB,
}: {
	maxDurationMs: number
	maxRegistryResponseMiB: number
}): typeof upgradeMenuLimits & { maxDurationMs: number; maxRegistryResponseBytes: number } {
	return { ...upgradeMenuLimits, maxDurationMs, maxRegistryResponseBytes: maxRegistryResponseMiB * mebibyte }
}

/**
 * Returns the GitHub requests one build may send: its share of the requests left above the floor, up to the most a
 * build sends.
 */
export function toUpgradeMenuRequestBudget(requestsAboveFloor: number): number {
	return Math.min(maxUpgradeMenuRequests, Math.floor(requestsAboveFloor * upgradeMenuQuotaShare))
}

/**
 * Wraps a request so a build sends at most its budget of GitHub API requests. The next request aborts the returned
 * signal with the budget failure. A request GitHub answers unchanged does not count.
 */
export function toBudgetedRequest({
	request,
	maxGithubRequests,
}: {
	request: typeof fetch
	maxGithubRequests: number
}): { request: typeof fetch; signal: AbortSignal } {
	// count GitHub API requests and abort the menu once it spends its budget
	const budget = new AbortController()
	let sentCount = 0
	const budgetedRequest = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : input)
		if (url.origin !== "https://api.github.com") {
			return request(input, init)
		}

		// stop the build at the first request past its budget
		if (sentCount >= maxGithubRequests) {
			budget.abort(new InspectionError(githubBudgetCode, toGithubBudgetMessage(maxGithubRequests)))
			throw budget.signal.reason
		}
		sentCount++

		// give back a request GitHub answered unchanged
		const response = await request(input, init)
		if (response.status === 304) {
			sentCount--
		}
		return response
	}
	return { request: budgetedRequest as typeof fetch, signal: budget.signal }
}

function toGithubBudgetMessage(maxGithubRequests: number): string {
	const count = maxGithubRequests.toLocaleString("en-US")
	return `Reading this repository needs more than ${count} GitHub requests, the most one upgrade menu may send right now. ${upgradeMenuRetryMessage}`
}

// read the memory a process holds, from the kernel on linux and from ps elsewhere
function readResidentBytes(processId: number): number {
	try {
		const kibibytes = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${processId}/status`, "utf8"))?.[1]
		return Number(kibibytes ?? 0) * 1024
	} catch {
		// ask ps where the kernel exposes no status file
		const output = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(processId)]).stdout.toString()
		return Number(output) * 1024 || 0
	}
}

// offer the sandbox listing for a known commit, and fail a build that names no commit
function settleOverMemory({
	request,
	maxMemoryMiB,
	resolve,
	reject,
}: {
	request: UpgradeMenuRequest
	maxMemoryMiB: number
	resolve: (upgradeMenu: UpgradeMenu) => void
	reject: (error: Error) => void
}): void {
	// fail a build that names no commit
	const message = `Reading this repository took more than ${maxMemoryMiB} MiB of memory. List upgrades in a sandbox instead.`
	if (!request.revision) {
		reject(new InspectionError("menu-failed", message))
		return
	}

	// answer a known commit as a repository the upgrade menu cannot read
	resolve({
		repository: { url: request.repositoryUrl, commit: request.revision },
		packageManager: { reason: message },
		dependencies: [],
		skipped: [],
		issue: message,
		unreadable: { reason: "limit", message },
	})
}

/**
 * Describes an upgrade menu that could not be built, with what the visitor can do next.
 */
export function toUpgradeMenuFailureMessage(error: unknown): string {
	if (!(error instanceof InspectionError)) {
		return `${upgradeMenuFailedMessage} ${upgradeMenuRetryMessage}`
	}
	if (error.code === "deadline") {
		return `${tookTooLongMessage} ${upgradeMenuRetryMessage}`
	}

	// pass the menu's own budget message through
	if (error.code === githubBudgetCode) {
		return error.message
	}

	// say when GitHub's rate limit lifts without naming the server's token
	const retryTime = Date.parse(error.retryAt ?? "")
	if (error.code === "github-rate-limit" && !Number.isNaN(retryTime)) {
		return toRateLimitMessage(retryTime)
	}

	// keep the library's own next step for a repository or a commit GitHub could not serve
	return explainedErrorCodes.has(error.code) ? error.message : `${upgradeMenuFailedMessage} ${upgradeMenuRetryMessage}`
}
