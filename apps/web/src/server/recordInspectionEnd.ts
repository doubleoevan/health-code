import { InspectionError } from "health-code"
import type { LaunchService } from "./admitInspections.ts"
import { SiteError } from "./inspectionSource.ts"
import { logInspection } from "./logInspection.ts"
import type { SandboxSweeps } from "./reclaimSandboxes.ts"
import { stoppedMessage } from "./stopInspections.ts"
import { type InspectionStore, restartMessage, type TerminalState } from "./storeInspections.ts"

// the store and the worker's services
type RecordInspectionEndOptions = {
	store: InspectionStore
	launch?: LaunchService
	sweeps: SandboxSweeps

	// the Inspection that ended, its error and terminal state, when it started and whether it was dispatched
	row: { id: string; repositoryUrl: string }
	error: unknown
	state: TerminalState
	started: number
	dispatched: boolean

	// whether the worker that ran the Inspection is still current, and what to do while SQLite rejects the writes
	isCurrent: () => boolean
	onAccountingUnavailable: () => void
}

/**
 * Records an Inspection's terminal failure, stop or interruption, retrying until SQLite accepts it, and sweeps a
 * runtime the failure left open.
 */
export async function recordInspectionEnd({
	store,
	launch,
	sweeps,
	row,
	error,
	state,
	started,
	dispatched,
	isCurrent,
	onAccountingUnavailable,
}: RecordInspectionEndOptions): Promise<void> {
	const failure = error instanceof InspectionError ? error : undefined
	const message = toFailureMessage(error, state)

	// invalidate the runtime inventory before any fallible writes can release this slot
	const hasOpenRuntime = Boolean(
		failure && (failure.cleanupId || failure.runtimeUsage?.runtimes.some((runtime) => !runtime.deleted)),
	)
	if (hasOpenRuntime) {
		sweeps.invalidate()
	}

	let delayMs = 1000
	while (isCurrent()) {
		try {
			store.fail({ id: row.id, state, dispatched, failure, message })

			// emit the terminal log after the transaction commits
			if (launch) {
				logInspection({
					row,
					state,
					durationMs: Date.now() - started,
					usage: failure?.runtimeUsage,
				})
			}

			// delete the runtime the failure left open now that its row is finished
			if (hasOpenRuntime) {
				void sweeps.sweep()
			}
			break
		} catch {
			// retain the slot and reservation until SQLite accepts the terminal updates
			onAccountingUnavailable()
			await Bun.sleep(delayMs)
			delayMs = Math.min(delayMs * 2, 60000)
		}
	}
}

// keep internal diagnostics out of the public message
function toFailureMessage(error: unknown, state: TerminalState): string {
	if (state !== "failed") {
		return state === "stopped" ? stoppedMessage : restartMessage
	}
	return error instanceof SiteError
		? error.message
		: "The inspection could not finish. Review the recorded steps and start a new inspection."
}
