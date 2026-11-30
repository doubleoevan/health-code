import { EventEmitter } from "node:events"
import { limitSettings, toRepositoryUrl, type UpgradeFeatures } from "health-code"
import type { SiteEvent } from "../report.ts"
import type { AdmissionRequest, LaunchService } from "./admitInspections.ts"
import { ReleaseFeatureCache } from "./cacheReleaseFeatures.ts"
import { UpgradeMenuBuilds } from "./discoverUpgrades.ts"
import { type InspectionChoice, type InspectionSource, SiteError } from "./inspectionSource.ts"
import type { LaunchLimits } from "./launchLimits.ts"
import { logInspection } from "./logInspection.ts"
import { type InspectionOutput, publishReport } from "./publishReport.ts"
import { SandboxSweeps } from "./reclaimSandboxes.ts"
import { AdmissionError, toUtcDay } from "./recordAdmissions.ts"
import { recordInspectionEnd } from "./recordInspectionEnd.ts"
import { InspectionStops } from "./stopInspections.ts"
import type { InspectionStore, TerminalState } from "./storeInspections.ts"

// coordinate queued inspections and notify subscribers when their state changes
export class Inspections {
	readonly changes = new EventEmitter()
	readonly stops: InspectionStops
	readonly upgradeMenuBuilds: UpgradeMenuBuilds
	private timers: ReturnType<typeof setInterval>[] = []

	// Share pending release requests for the same package versions.
	private readonly featureLookups = new ReleaseFeatureCache()
	private readonly sweeps: SandboxSweeps
	private maintenanceHealthy = true
	private lifecycle = 0

	// track running executions independently of durable inspection state
	private active = 0
	private ready = false
	private isShuttingDown = false
	private readonly executions = new Set<Promise<void>>()
	constructor(
		readonly store: InspectionStore,
		private readonly source: InspectionSource,
		private readonly concurrency = 2,
		readonly launch?: LaunchService,
	) {
		if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
			throw new Error("Invalid inspection concurrency")
		}
		this.stops = new InspectionStops(store)
		this.sweeps = new SandboxSweeps({
			store,
			source,
			launch,
			readLifecycle: () => this.lifecycle,
			onInventoryChecked: () => this.drain(),
		})
		this.upgradeMenuBuilds = new UpgradeMenuBuilds(store, source, this.changes, launch)
		this.changes.setMaxListeners(0)
	}

	async features(choice: Parameters<InspectionStore["upgradeMenuTarget"]>[0]): Promise<UpgradeFeatures> {
		// Accept only an exact target from a published upgrade menu.
		const target = this.store.upgradeMenuTarget(choice)
		if (!target || !this.source.features) {
			throw new SiteError("Release notes are unavailable for this target.")
		}

		return this.featureLookups.read(target, (upgrade) => this.source.features!(upgrade))
	}

	// Expose completion of the startup sweep to the readiness probe.
	get recovered(): boolean {
		return this.ready
	}

	// Require both the runtime inventory and accounting to be healthy before offering a paid slot.
	private get workerAvailable(): boolean {
		return this.ready && this.sweeps.isInventoryHealthy && this.maintenanceHealthy
	}
	get paused(): boolean {
		if (!this.launch) {
			return false
		}

		// Account for pending reservations when showing the daily cost budget.
		const { current, available } = this.launch.settings
		return (
			!this.workerAvailable ||
			!this.launch.configured ||
			!available ||
			// Reserve room for one full inspection before offering a paid start.
			current.maxCostUsd <= 0 ||
			this.store.admission.liability(toUtcDay()) + Math.ceil(current.maxCostUsd * 1e6) > current.dailyMicros
		)
	}
	async admit(
		input: string,
		request: AdmissionRequest,
		choice?: InspectionChoice,
	): Promise<{ id: string; reused: boolean }> {
		if (!this.launch) {
			throw new AdmissionError(503, "Paid admission is unavailable.")
		}

		return this.launch.admit({
			input,
			choice,
			request,
			source: this.source,
			store: this.store,

			// Recheck the worker after the external challenge resolves.
			workerAvailable: () => this.workerAvailable,
			wake: () => this.drain(),
		})
	}
	async start(sleep: (milliseconds: number) => Promise<void> = Bun.sleep): Promise<void> {
		// Interrupt stale inspections before reclaiming their sandboxes.
		const lifecycle = ++this.lifecycle

		// Defer claims until the previous worker’s runtimes have been reconciled.
		await this.sweeps.recoverAtStartup(lifecycle, sleep)
		if (lifecycle !== this.lifecycle) {
			return
		}

		// start claiming work after sandbox recovery succeeds
		const settings = this.launch?.settings
		if (settings) {
			const refresh = async (): Promise<void> => {
				try {
					await settings.refresh()
				} catch {
					console.error("Launch limits refresh failed")
				}

				// Keep persisted reservations within the new ceilings.
				if (lifecycle !== this.lifecycle) {
					return
				}

				// apply lowered ceilings and drop expired visitor digests
				try {
					this.store.admission.tightenQueued(settings.current.maxCostUsd)
					this.store.admission.prune()
					this.store.upgradeMenus.prune()
					this.maintenanceHealthy = true
				} catch {
					// Suspend paid work while accounting maintenance cannot reach the store.
					this.pauseAccounting()
					return
				}
				this.drain()
			}

			// Avoid installing timers on a worker stopped during limits refresh.
			await refresh()
			if (lifecycle !== this.lifecycle) {
				return
			}
			this.timers.push(setInterval(() => void refresh(), 60000).unref())
		}

		// sweep for every worker that can allocate a sandbox
		this.timers.push(setInterval(() => void this.sweep(), 300000).unref())
		this.ready = true
		this.drain()
	}
	// sweep the deployment's runtimes now
	sweep(now = Date.now()): Promise<void> {
		return this.sweeps.sweep(now)
	}

	// stop one inspection and wake its subscribers
	stopInspection(id: string): void {
		this.stops.stop(id)
		this.changes.emit(id)
		this.changes.emit("queue")
	}

	/**
	 * Closes admission, stops every running Inspection through the stop path and waits up to the grace period for each
	 * to record its settlement, then stops the worker. Stopping the worker ends the retry loop that writes the settlement.
	 */
	async shutDown(graceMs: number): Promise<void> {
		this.ready = false
		this.isShuttingDown = true
		for (const id of this.stops.runningIds()) {
			this.stopInspection(id)
		}

		// wait for each to record its settlement, then stop the worker
		await Promise.race([Promise.allSettled(this.executions), Bun.sleep(graceMs)])
		this.stop()
	}

	stop(): void {
		this.lifecycle++
		this.ready = false
		for (const timer of this.timers) {
			clearInterval(timer)
		}
		this.timers = []
	}

	submit(input: string, choice?: InspectionChoice): string {
		// validate the repository and queue capacity before persisting a submission
		const url = toRepositoryUrl(input)
		if (this.launch) {
			throw new Error("Hosted inspections require visitor admission")
		}
		const id = this.store.enqueue(url, choice)

		// Let the submission return its durable ID before starting external work.
		setTimeout(() => this.drain(), 0)
		return id
	}

	private pauseAccounting(): void {
		this.maintenanceHealthy = !this.launch
		console.error("Inspection accounting unavailable. Retrying.")
	}
	private claimNext(): ReturnType<InspectionStore["claim"]> {
		try {
			// Keep unfunded inspections in FIFO order until the operator restores spending.
			const launch = this.launch
			if (
				launch &&
				(!launch.configured ||
					!launch.settings.available ||
					// Recheck funding against all current reservations at the moment of dispatch.
					launch.settings.current.maxCostUsd <= 0 ||
					!this.store.admission.canDispatch(launch.settings.current.dailyMicros))
			) {
				return null
			}

			return this.store.claim()
		} catch {
			// Preserve the queue when funding or the durable claim cannot be read.
			this.pauseAccounting()
			return null
		}
	}
	private drain(): void {
		// Claim queued work only while a worker slot is free.
		while (this.workerAvailable && this.active < (this.launch?.settings.current.concurrency ?? this.concurrency)) {
			const row = this.claimNext()
			if (!row) {
				return
			}
			this.active++
			this.changes.emit("queue")

			// notify subscribers and refill the slot when execution settles
			this.changes.emit(row.id)
			const execution: Promise<void> = this.execute(row).finally(() => {
				this.executions.delete(execution)
				this.active--
				this.drain()
			})

			// keep the execution so a shutdown can wait for it
			this.executions.add(execution)
		}
	}

	// name how an Inspection that threw ended: interrupted by a shutdown, stopped by a visitor or failed
	private toTerminalState(id: string): TerminalState {
		if (this.isShuttingDown) {
			return "interrupted"
		}
		return this.stops.isStopping(id) ? "stopped" : "failed"
	}

	// Compare the worker and settings that admitted this claim with their current state.
	private canStartVerified(lifecycle: number, settings?: LaunchLimits): boolean {
		if (!this.workerAvailable || lifecycle !== this.lifecycle) {
			return false
		}
		return !this.launch || (this.launch.settings.available && settings === this.launch.settings.current)
	}

	// Save the license at the inspected commit for live output.
	private async recordInspectedLicense(
		row: { id: string; repositoryUrl: string },
		commit?: string,
	): Promise<string | null> {
		const license = commit ? await this.lookUpLicense({ url: row.repositoryUrl, commit }) : null
		this.store.saveInspectedLicense(row.id, license)
		return license
	}

	// Keep findings available if GitHub cannot identify the license.
	private async lookUpLicense(
		repository: { url: string; commit: string },
		knownLicense: string | null = null,
	): Promise<string | null> {
		return knownLicense ?? this.source.license(repository).catch(() => null)
	}

	private async execute(row: { id: string; repositoryUrl: string }): Promise<void> {
		// persist each event before waking its subscribers
		const started = Date.now()
		const lifecycle = this.lifecycle
		let libraryId: string | undefined
		let dispatched = false
		const stopSignal = this.stops.register(row.id)
		const emit = (event: SiteEvent): void => {
			// Register the library identity as soon as its first event arrives.
			if (event.type === "inspection.started") {
				libraryId = event.inspectionId
				this.sweeps.lease(libraryId, started)
			}
			this.store.append(row.id, event)
			this.changes.emit(row.id)
		}
		try {
			// confirm repository visibility before starting an inspection
			const checkout = this.store.checkout(row.id)
			const choice = this.store.requestedWork(row.id, checkout)
			const { revision } = choice
			const settings = this.launch?.settings.current
			const limits = settings && this.store.admission.workerLimits(row.id, settings)
			await this.source.verify(
				row.repositoryUrl,
				checkout && limits ? { repositoryId: checkout.repositoryId, maxSizeKiB: limits.maxSizeKiB } : undefined,
			)

			// Show live output when GitHub confirms the license at the inspected commit.
			const inspectedLicense = await this.recordInspectedLicense(row, revision)

			// honor a stop requested before the sandbox starts
			stopSignal.throwIfAborted()

			// Recheck a claimed job if admission changed while GitHub verified its repository.
			if (!this.canStartVerified(lifecycle, settings)) {
				// Keep the reservation while the job waits for current settings.
				this.store.requeue(row.id)
				this.changes.emit(row.id)
				this.changes.emit("queue")
				return
			}
			dispatched = true
			const deadlineSignal = AbortSignal.timeout(this.source.maxDurationMs ?? limitSettings.siteInspectionTime.ceiling)

			// Verify checkout identity before publishing a cached report.
			let output: InspectionOutput
			try {
				output = await this.source.inspect(row.repositoryUrl, emit, {
					...choice,
					revision,
					settings: limits,
					signal: AbortSignal.any([deadlineSignal, stopSignal]),
					reuseUpgrade: this.store.upgrades.reader(row.id),
					onUsage: (usage) => this.store.spend.record(row.id, usage),
				})
			} finally {
				// let the sweep reclaim a failed deletion even while terminal writes retry
				if (libraryId) {
					this.sweeps.release(libraryId)
				}
			}

			if (
				revision &&
				(revision !== output.report.repository.commit || row.repositoryUrl !== output.report.repository.url)
			) {
				throw new Error("Inspection repository or commit mismatch")
			}

			// Look up the license again only when the start of the inspection left it unverified.
			const license = await this.lookUpLicense(output.report.repository, inspectedLicense)
			const publication = publishReport(output, license)
			this.store.finish(row.id, publication)

			// Write a terminal log after report publication commits.
			if (this.launch) {
				logInspection({
					row,
					state: "complete",
					durationMs: Date.now() - started,
					usage: output.report.version === 2 ? output.report.runtimeUsage : undefined,
					upgrades: publication.card.upgrades,
				})
			}
		} catch (error) {
			// name the outcome, then record it until SQLite accepts the terminal updates
			await recordInspectionEnd({
				store: this.store,
				launch: this.launch,
				sweeps: this.sweeps,
				row,
				error,
				state: this.toTerminalState(row.id),
				started,
				dispatched,
				isCurrent: () => lifecycle === this.lifecycle,
				onAccountingUnavailable: () => this.pauseAccounting(),
			})
		} finally {
			// forget the stop request before waking subscribers
			this.stops.unregister(row.id)
			this.changes.emit(row.id)
		}
	}
}
