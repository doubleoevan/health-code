import { builtInLimits, limitSettings } from "health-code"
import type { LaunchService } from "./admitInspections.ts"
import type { InspectionSource } from "./inspectionSource.ts"
import { logInspection } from "./logInspection.ts"
import type { InspectionStore } from "./storeInspections.ts"

type SandboxSweepsOptions = {
	store: InspectionStore
	source: InspectionSource
	launch?: LaunchService

	// the worker's current lifecycle, and what to do once a sweep confirms the runtime inventory
	readLifecycle: () => number
	onInventoryChecked: () => void
}

/**
 * Sweeps the deployment's sandboxes at startup and on a schedule, and tracks whether the runtime inventory is clean
 * enough to offer paid work.
 */
export class SandboxSweeps {
	private isSweeping = false
	private isSweepQueued = false
	private hasHealthyInventory = true
	private failureRevision = 0
	private hasInterruptedUpgradeMenus = false

	// the library IDs of running Inspections and when each started
	private readonly leases = new Map<string, number>()

	// the store, the source and the launch service the sweeps use, and the worker's lifecycle hooks
	private readonly store: InspectionStore
	private readonly source: InspectionSource
	private readonly launch: LaunchService | undefined
	private readonly readLifecycle: () => number
	private readonly onInventoryChecked: () => void

	constructor({ store, source, launch, readLifecycle, onInventoryChecked }: SandboxSweepsOptions) {
		this.store = store
		this.source = source
		this.launch = launch
		this.readLifecycle = readLifecycle
		this.onInventoryChecked = onInventoryChecked
	}

	get isInventoryHealthy(): boolean {
		return this.hasHealthyInventory
	}

	// keep a running Inspection's runtimes out of the sweep
	lease(libraryId: string, started: number): void {
		this.leases.set(libraryId, started)
	}

	// let the sweep reclaim a finished Inspection's runtimes
	release(libraryId: string): void {
		this.leases.delete(libraryId)
	}

	// close paid work until a sweep that starts after this failure confirms the runtime inventory
	invalidate(): void {
		this.failureRevision++
		this.hasHealthyInventory = false
	}

	/**
	 * Interrupts the previous process's work and retries the startup sweep with backoff until the runtime inventory
	 * confirms it, then settles the ended Inspections' reservations.
	 */
	async recoverAtStartup(lifecycle: number, sleep: (milliseconds: number) => Promise<void>): Promise<void> {
		let delayMs = 1000

		// retry the startup sweep before accepting queued work
		for (;;) {
			try {
				await this.recoverPreviousProcess(lifecycle)
				return
			} catch {
				// back off between recovery attempts for up to one minute
				console.error("Deployment sandbox sweep failed. Retrying before starting inspections.")
				await sleep(delayMs)

				// drop the retry when recovery belongs to a stopped worker
				if (lifecycle !== this.readLifecycle()) {
					return
				}
				delayMs = Math.min(60000, delayMs * 2)
			}
		}
	}

	// interrupt the previous process's work, then settle its reservations once the runtime inventory confirms deletion
	private async recoverPreviousProcess(lifecycle: number): Promise<void> {
		// fail the builds the previous process left, once, so a retry leaves this process's builds alone
		if (!this.hasInterruptedUpgradeMenus) {
			this.store.upgradeMenus.interrupt()
			this.hasInterruptedUpgradeMenus = true
		}
		this.launch?.resumeQueued(this.store)
		const interruptedRows = this.store.interrupt()

		// record interrupted Inspections before reconciling their runtimes
		if (this.launch) {
			for (const row of interruptedRows) {
				logInspection({ row, state: "interrupted", durationMs: row.durationMs })
			}
		}

		// confirm the runtime inventory before settling abandoned reservations
		const remainingRuntimeCount = await this.source.recover()
		if (lifecycle !== this.readLifecycle()) {
			return
		}

		// release the old reservations once the runtime inventory confirms deletion
		if (remainingRuntimeCount !== 0) {
			throw new Error("Sweep still pending")
		}
		this.store.spend.settleEndedInspections({
			estimateMaxCost: (durationMs) => this.source.estimateMaxCost?.(durationMs) ?? 0,
		})
		this.store.admission.closeInterrupted()
	}

	/**
	 * Deletes the runtimes of finished Inspections and the unattributed runtimes past the age cutoff, and runs one more
	 * sweep after the current one when another is requested while it runs.
	 */
	async sweep(now = Date.now()): Promise<void> {
		if (this.isSweeping) {
			this.isSweepQueued = true
			return
		}

		// mark the sweep, note the state it starts from and age runtimes past the deadline and the teardown allowance
		this.isSweeping = true
		const revision = this.failureRevision
		const lifecycle = this.readLifecycle()
		const createdBefore =
			now - (this.source.maxDurationMs ?? limitSettings.siteInspectionTime.ceiling) - builtInLimits.teardownMs

		// expire an active lease after the worker deadline and teardown allowance
		const liveInspectionIds = new Set(
			[...this.leases].filter(([, started]) => started >= createdBefore).map(([id]) => id),
		)

		try {
			// delete a finished Inspection's runtimes at once, and leave the age cutoff to runtimes the site cannot attribute
			const leasedIds = new Set(this.leases.keys())
			const finishedInspectionIds = this.store.finishedLibraryIds(createdBefore).difference(leasedIds)
			const remainingRuntimeCount = await this.source.recover({
				liveInspectionIds,
				finishedInspectionIds,
				createdBefore,
			})

			// discard a runtime inventory taken before a newer sweep failure or worker restart
			if (revision !== this.failureRevision || lifecycle !== this.readLifecycle()) {
				return
			}

			// settle interrupted work only after the scoped runtime inventory confirms deletion
			this.hasHealthyInventory = remainingRuntimeCount === 0
			if (this.hasHealthyInventory) {
				this.store.admission.closeInterrupted(createdBefore)
			}
			this.onInventoryChecked()
		} catch {
			// discard a late failure from a stopped worker
			if (lifecycle !== this.readLifecycle()) {
				return
			}

			// keep paid admission closed until a fresh runtime inventory succeeds
			this.hasHealthyInventory = false
			console.error("Scheduled deployment sandbox sweep failed. Retrying next sweep.")
		} finally {
			this.isSweeping = false

			// start the sweep requested while this one ran, unless the worker stopped
			const isFollowUpDue = this.isSweepQueued && lifecycle === this.readLifecycle()
			this.isSweepQueued = false
			if (isFollowUpDue) {
				await this.sweep()
			}
		}
	}
}
