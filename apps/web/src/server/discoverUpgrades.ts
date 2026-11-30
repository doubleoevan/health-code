import type { EventEmitter } from "node:events"
import { type InspectionReport, limitSettings, toRepositoryUrl, toUpgradeMenuReport, toUtcTime } from "health-code"
import type { SiteEvent } from "../report.ts"
import type { AdmissionRequest, LaunchService } from "./admitInspections.ts"
import {
	maxUpgradeMenuRequests,
	minUpgradeMenuRequests,
	toUpgradeMenuFailureMessage,
	toUpgradeMenuRequestBudget,
	upgradeMenuUnavailableMessage,
} from "./buildUpgradeMenu.ts"
import type { InspectionSource } from "./inspectionSource.ts"
import { publishReport } from "./publishReport.ts"
import { AdmissionError, type RepositoryHead, toUtcDay, type Visitor } from "./recordAdmissions.ts"
import type { InspectionStore } from "./storeInspections.ts"
import type { StartUpgradeMenuOptions } from "./storeUpgradeMenus.ts"

// the builds allowed to wait for a free slot before a submission is rejected
const maxWaitingBuilds = 8
const savedUpgradeMenusMessage = "Saved upgrade menus stay open."

// the GitHub requests one head lookup sends
const headLookupRequests = 2

// how long a resolved head answers repeat submissions, and how many heads are kept
const headLifetimeMs = 60000
const maxSavedHeads = 500

// a build's saved row, and whether it spends from the upgrade menu request budget
type StartBuildOptions = Omit<StartUpgradeMenuOptions, "makeId"> & { isBudgeted?: boolean }

/**
 * Builds upgrade menus in the server and reuses saved ones.
 */
export class UpgradeMenuBuilds {
	private runningBuildCount = 0
	private readonly waitingBuilds: (() => void)[] = []

	// the builds waiting for an upgrade menu request budget, and the wakeups they wait on
	private budgetWaitCount = 0
	private readonly budgetWakeups: (() => void)[] = []

	// the GitHub requests admitted builds can still send, and the heads resolved in the last minute
	private pendingRequestCount = 0
	private readonly heads = new Map<string, { head: RepositoryHead; expires: number }>()
	constructor(
		private readonly store: InspectionStore,
		private readonly source: InspectionSource,
		private readonly changes: EventEmitter,
		private readonly launch?: LaunchService,
	) {}

	/**
	 * Returns a saved or running upgrade menu for the repository's head, or starts a fresh build.
	 */
	async discover(input: string, request?: AdmissionRequest): Promise<{ id: string; reused: boolean }> {
		const repositoryUrl = toRepositoryUrl(input)
		if (!this.source.upgradeMenu) {
			throw new AdmissionError(503, upgradeMenuUnavailableMessage)
		}

		// build from the default branch head without visitor limits on a local site
		const day = toUtcDay()
		if (!this.launch || !request) {
			return this.startBuild({ repositoryUrl, day })
		}

		// answer a repeat submission from a head resolved in the last minute, without a GitHub request
		const recentHead = this.heads.get(repositoryUrl)
		const isRecentHeadFresh = recentHead !== undefined && recentHead.expires > Date.now()
		const recentUpgradeMenuId = isRecentHeadFresh ? this.findSavedUpgradeMenu(recentHead.head, day) : undefined
		if (recentUpgradeMenuId) {
			return { id: recentUpgradeMenuId, reused: true }
		}

		// read the head once so the menu, its cache key and a later selection agree on one commit
		const head = await this.resolveHeadWithinFloor(repositoryUrl)
		const savedUpgradeMenuId = this.findSavedUpgradeMenu(head, day)
		if (savedUpgradeMenuId) {
			return { id: savedUpgradeMenuId, reused: true }
		}

		// check the visitor, capacity and GitHub request limits before a fresh build
		const identity = request.identify()
		this.requireCapacity(identity, day)
		return this.startBuild({
			repositoryUrl: head.canonicalUrl ?? repositoryUrl,
			revision: head.revision,
			cacheKey: this.launch.toUpgradeMenuCacheKey(head),
			identity,
			day,
			isBudgeted: true,
		})
	}

	// find a saved upgrade menu or sandbox listing for the head and count the reuse
	private findSavedUpgradeMenu(head: RepositoryHead, day: string): string | undefined {
		if (!this.launch) {
			return undefined
		}
		const sandboxListingId = this.store.admission.reuse(this.launch.toSandboxListingCacheKey(head), day)?.id

		// fall back to the upgrade menu the server built for the head
		const upgradeMenuCacheKey = this.launch.toUpgradeMenuCacheKey(head)
		const savedUpgradeMenuId = sandboxListingId ?? this.store.upgradeMenus.reuse(upgradeMenuCacheKey)
		if (savedUpgradeMenuId) {
			this.store.admission.count("menuReuses", day)
		}
		return savedUpgradeMenuId
	}

	private async resolveHead(repositoryUrl: string): Promise<RepositoryHead> {
		if (!this.source.resolve || !this.launch) {
			throw new AdmissionError(503, upgradeMenuUnavailableMessage)
		}

		// reject a private, missing or oversized repository
		const head = await this.source.resolve(repositoryUrl)
		this.launch.requireHostedSize(head)

		// remember the head for a minute and drop the oldest past the limit
		this.heads.delete(repositoryUrl)
		this.heads.set(repositoryUrl, { head, expires: Date.now() + headLifetimeMs })
		const oldestHeadKey = this.heads.size > maxSavedHeads ? this.heads.keys().next() : undefined
		if (oldestHeadKey && !oldestHeadKey.done) {
			this.heads.delete(oldestHeadKey.value)
		}
		return head
	}

	// hold the lookup's requests against the floor while it runs, so submissions at once cannot cross it together
	private async resolveHeadWithinFloor(repositoryUrl: string): Promise<RepositoryHead> {
		this.requireGithubRequests(headLookupRequests)
		this.pendingRequestCount += headLookupRequests

		// release the hold however the lookup ends
		try {
			return await this.resolveHead(repositoryUrl)
		} finally {
			this.releaseGithubRequests(headLookupRequests)
		}
	}

	// return requests an admitted build or lookup held back and let the waiting builds try again
	private releaseGithubRequests(requestCount: number): void {
		this.pendingRequestCount -= requestCount
		for (const wake of this.budgetWakeups.splice(0)) {
			wake()
		}
	}

	// keep the last requests of the hour for paid inspections, counting what admitted builds can still send
	private requireGithubRequests(neededRequestCount: number): void {
		const requestsAboveFloor = this.countRequestsAboveFloor()
		if (requestsAboveFloor !== undefined && requestsAboveFloor < neededRequestCount) {
			throw this.toPausedError()
		}
	}

	// give a fresh build its share of the requests above the floor, so one repository cannot spend them all
	private takeUpgradeMenuRequestBudget(): number | undefined {
		const requestsAboveFloor = this.countRequestsAboveFloor()
		const maxGithubRequests =
			requestsAboveFloor === undefined ? maxUpgradeMenuRequests : toUpgradeMenuRequestBudget(requestsAboveFloor)
		if (maxGithubRequests < minUpgradeMenuRequests) {
			return undefined
		}

		// hold the share back until the build ends
		this.pendingRequestCount += maxGithubRequests
		return maxGithubRequests
	}

	// wait until admitted builds free their share or GitHub resets the count, and fail at the menu's deadline
	private async waitForUpgradeMenuRequestBudget(deadline: number): Promise<number> {
		this.budgetWaitCount++
		try {
			for (;;) {
				const maxGithubRequests = this.takeUpgradeMenuRequestBudget()
				if (maxGithubRequests !== undefined) {
					return maxGithubRequests
				}

				// stop waiting at the deadline with the time the pause lifts
				const now = Date.now()
				if (now >= deadline) {
					throw this.toPausedError()
				}

				// wake on a freed share, the reset or the deadline, whichever comes first
				const wakeup = Promise.withResolvers<void>()
				this.budgetWakeups.push(wakeup.resolve)
				const wakeAt = Math.min(this.source.githubQuota?.()?.resetAt ?? deadline, deadline)
				const timer = setTimeout(wakeup.resolve, Math.max(0, wakeAt - now))
				await wakeup.promise
				clearTimeout(timer)
			}
		} finally {
			// leave the waiting builds' count when the build starts or fails
			this.budgetWaitCount--
		}
	}

	// count the GitHub requests left this hour above the floor, less what admitted builds can still send
	private countRequestsAboveFloor(): number | undefined {
		const githubQuota = this.source.githubQuota?.()
		const githubQuotaFloor = this.launch?.settings.current.githubQuotaFloor
		if (!githubQuota || githubQuotaFloor === undefined || githubQuota.resetAt <= Date.now()) {
			return undefined
		}
		return githubQuota.remaining - this.pendingRequestCount - githubQuotaFloor
	}

	// pause fresh menus until GitHub resets the count
	private toPausedError(): AdmissionError {
		const resetTime = toUtcTime(this.source.githubQuota?.()?.resetAt ?? Date.now())
		return new AdmissionError(503, `New upgrade menus are paused until ${resetTime}. ${savedUpgradeMenusMessage}`)
	}

	// check the operator's pause, the visitor's daily limit and the waiting builds
	private requireCapacity(identity: Visitor, day: string): void {
		// offer the sandbox listing while the operator has paused fresh menus
		const { dailyVisitorUpgradeMenus, upgradeMenuConcurrency } = this.launch?.settings.current ?? {}
		if (upgradeMenuConcurrency === 0) {
			throw new AdmissionError(503, `New upgrade menus are paused. ${savedUpgradeMenusMessage}`, {
				shouldOfferSandboxListing: true,
			})
		}

		// refuse a visitor at the daily limit and count the refusal
		const freshUpgradeMenuCount = this.store.upgradeMenus.countFreshUpgradeMenus(identity, day)
		if (dailyVisitorUpgradeMenus !== undefined && freshUpgradeMenuCount >= dailyVisitorUpgradeMenus) {
			this.store.admission.count("menuLimitHits", day)
			throw new AdmissionError(
				429,
				`You have reached today’s limit of ${dailyVisitorUpgradeMenus} upgrade menus. It resets at 00:00 UTC. ${savedUpgradeMenusMessage}`,
			)
		}

		// refuse a submission when the waiting builds are at their limit
		const buildCount = this.runningBuildCount + this.waitingBuilds.length + this.budgetWaitCount
		if (buildCount >= (upgradeMenuConcurrency ?? 1) + maxWaitingBuilds) {
			throw new AdmissionError(429, "The upgrade menu is busy. Try again in a minute.")
		}
	}

	private startBuild({ isBudgeted = false, ...startOptions }: StartBuildOptions): { id: string; reused: boolean } {
		// hand a simultaneous submission the build that won the cache key
		const startResult = this.store.upgradeMenus.start({ ...startOptions, makeId: this.store.makeId })
		if (startResult.reused) {
			return startResult
		}

		// count the fresh build and build in the background
		this.store.admission.count("menus", startOptions.day)
		const { repositoryUrl, revision } = startOptions
		const build = this.build({ id: startResult.id, repositoryUrl, revision, isBudgeted })
		void build.catch(() => console.error("An upgrade menu could not be saved."))
		return startResult
	}

	private async build({
		id,
		repositoryUrl,
		revision,
		isBudgeted,
	}: {
		id: string
		repositoryUrl: string
		revision?: string
		isBudgeted: boolean
	}): Promise<void> {
		// save each event, then announce the change
		const timeline: SiteEvent[] = []
		const onEvent = (event: SiteEvent): void => {
			timeline.push(event)
			this.store.append(id, event)
			this.changes.emit(id)
		}

		// hold back the GitHub requests the build can send before any later submission counts them
		const deadline = Date.now() + (this.source.upgradeMenuDurationMs ?? limitSettings.siteUpgradeMenuTime.defaultValue)
		let maxGithubRequests = isBudgeted ? this.takeUpgradeMenuRequestBudget() : maxUpgradeMenuRequests
		let hasSlot = false
		try {
			// wait for a budget and a free slot, then build the menu
			maxGithubRequests ??= await this.waitForUpgradeMenuRequestBudget(deadline)
			await this.takeSlot()
			hasSlot = true
			const { maxUpgradeMenuResponseMiB, maxUpgradeMenuMemoryMiB } = this.launch?.settings.current ?? {}
			const upgradeMenu = await this.source.upgradeMenu?.(repositoryUrl, {
				revision,
				maxRegistryResponseMiB: maxUpgradeMenuResponseMiB,
				maxMemoryMiB: maxUpgradeMenuMemoryMiB,
				maxGithubRequests,
				onEvent,
			})
			if (!upgradeMenu) {
				throw new Error(upgradeMenuUnavailableMessage)
			}

			// save the menu in the shape a sandbox listing publishes
			const upgradeMenuReport = toUpgradeMenuReport(upgradeMenu, timeline as InspectionReport["timeline"])
			this.store.finish(id, publishReport({ report: upgradeMenuReport, upgradeMenu }, null))

			// let the next submission build again after an incomplete registry lookup
			if (upgradeMenuReport.selection.registryLookupIssue) {
				this.store.upgradeMenus.release(id)
			}
		} catch (error) {
			// let the next submission build again
			this.store.upgradeMenus.release(id)
			const message = error instanceof AdmissionError ? error.message : toUpgradeMenuFailureMessage(error)
			this.store.fail({ id, message, dispatched: true })
		} finally {
			// return the budget a budgeted build held
			if (isBudgeted) {
				this.releaseGithubRequests(maxGithubRequests ?? 0)
			}

			// return the slot and announce the change
			if (hasSlot) {
				this.releaseSlot()
			}
			this.changes.emit(id)
		}
	}

	// run at most the configured number of builds and let the rest wait in order
	private async takeSlot(): Promise<void> {
		if (this.runningBuildCount >= this.slotCount) {
			await new Promise<void>((resolve) => this.waitingBuilds.push(resolve))
		} else {
			this.runningBuildCount++
		}
	}

	// free the slot, then start waiting builds up to the limit the operator set last
	private releaseSlot(): void {
		this.runningBuildCount--
		while (this.runningBuildCount < this.slotCount && this.waitingBuilds.length) {
			this.runningBuildCount++
			this.waitingBuilds.shift()?.()
		}
	}

	private get slotCount(): number {
		return Math.max(1, this.launch?.settings.current.upgradeMenuConcurrency ?? 1)
	}
}
