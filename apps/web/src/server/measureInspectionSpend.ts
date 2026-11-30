import type { Database } from "bun:sqlite"
import { type RuntimeUsage, toUsageCosts } from "health-code"
import type { AdmissionLedger } from "./recordAdmissions.ts"

// the sandbox actions that start a runtime the site pays for
const startActions = new Set(["created", "model-request-sandbox-started", "model-relay-started"])

type MeasuredUsage = Parameters<AdmissionLedger["settle"]>[1] & {}
type SandboxEvent = { sandboxId: string; action: string; timestamp: string }

// the estimate of a duration's cost and the settlement time
type SettlementPricing = {
	estimateMaxCost: (durationMs: number) => number
	settledAt: number
}

// the settlement pricing, with the settlement time defaulting to now
type SettleEndedInspectionsOptions = Omit<SettlementPricing, "settledAt"> & { settledAt?: number }

// the recorded usage to price and each sandbox's delete time
type UsagePricing = SettlementPricing & {
	usage: RuntimeUsage
	deletionTimes: Map<string, number>
}

// the sandbox events to price
type EventPricing = SettlementPricing & {
	events: SandboxEvent[]
}

// the model usage and the runtime prices one settlement adds up
type MeasuredUsageOptions = {
	modelCostUsd: number
	modelReservedUsd: number
	runtimes: { upperBoundUsd: number }[]
}

/**
 * Keeps each Inspection's last measured spend, and settles an interrupted, stopped or failed Inspection at what it
 * measured.
 */
export class InspectionSpendRecords {
	constructor(
		private readonly database: Database,
		private readonly admission: AdmissionLedger,
	) {
		database.exec("CREATE TABLE IF NOT EXISTS inspection_usage(id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
	}

	// keep the latest usage the library reported after a settled model call
	record(id: string, usage: RuntimeUsage): void {
		this.database
			.query("INSERT INTO inspection_usage VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload")
			.run(id, JSON.stringify(usage))
	}

	/**
	 * Settles each unsettled interrupted, stopped or failed Inspection at the larger of its recorded usage and its
	 * sandbox events for each runtime, with each open runtime priced to the settlement. A row with neither keeps its full
	 * reservation for `closeInterrupted`.
	 */
	settleEndedInspections({ estimateMaxCost, settledAt = Date.now() }: SettleEndedInspectionsOptions): void {
		const rows = this.database
			.query<{ id: string; usage: string | null }, [number]>(
				`SELECT a.id, u.payload usage FROM admissions a JOIN inspections i USING(id) LEFT JOIN inspection_usage u USING(id)
				WHERE a.settled IS NULL AND i.state IN ('interrupted','stopped','failed') AND unixepoch(i.updated)*1000<=?`,
			)
			.all(settledAt)

		// price each runtime from both records, so a replacement runtime started after the last usage still counts
		for (const { id, usage } of rows) {
			const recordedUsage = usage ? (JSON.parse(usage) as RuntimeUsage) : undefined
			const events = this.readSandboxEvents(id)

			// end an open runtime's recorded usage at its delete event when one arrived
			const deletionTimes = toDeletionTimes(events)
			const usagePrices = recordedUsage
				? toUsagePrices({ usage: recordedUsage, estimateMaxCost, settledAt, deletionTimes })
				: new Map<string, number>()
			const eventPrices = toEventPrices({ events, estimateMaxCost, settledAt })
			if (!recordedUsage && !eventPrices.size) {
				continue
			}

			// take the larger price of each runtime, and add the model cost and the reservations still recorded
			const runtimeIds = new Set([...usagePrices.keys(), ...eventPrices.keys()])
			const runtimes = [...runtimeIds].map((runtimeId) => ({
				upperBoundUsd: Math.max(usagePrices.get(runtimeId) ?? 0, eventPrices.get(runtimeId) ?? 0),
			}))
			const measuredUsage = toMeasuredUsage({
				modelCostUsd: recordedUsage?.modelCostUsd ?? 0,
				modelReservedUsd: recordedUsage?.modelReservedUsd ?? 0,
				runtimes,
			})

			// settle once. a later full reservation skips a settled row
			this.admission.settle(id, measuredUsage)
		}
	}

	private readSandboxEvents(id: string): SandboxEvent[] {
		return this.database
			.query<{ payload: string }, [string]>(
				"SELECT payload FROM events WHERE id=? AND json_extract(payload,'$.type')='sandbox.event' ORDER BY sequence",
			)
			.all(id)
			.map((row) => JSON.parse(row.payload) as SandboxEvent)
	}
}

// price each runtime the usage recorded, extending one it left open to its recorded deletion or to the settlement
function toUsagePrices({ usage, estimateMaxCost, settledAt, deletionTimes }: UsagePricing): Map<string, number> {
	const usageAsOf = Date.parse(usage.usageAsOf)
	return new Map(
		usage.runtimes.map((runtime) => {
			const elapsedMs = Math.max(0, (deletionTimes.get(runtime.id) ?? settledAt) - usageAsOf)
			return [runtime.id, runtime.deleted ? runtime.upperBoundUsd : estimateMaxCost(runtime.durationMs + elapsedMs)]
		}),
	)
}

// find when each sandbox's delete event arrived
function toDeletionTimes(events: SandboxEvent[]): Map<string, number> {
	return new Map(
		events
			.filter(({ action }) => action === "deleted")
			.map(({ sandboxId, timestamp }) => [sandboxId, Date.parse(timestamp)]),
	)
}

// price each sandbox from its start event to its delete event, or to the settlement when none arrived
function toEventPrices({ events, estimateMaxCost, settledAt }: EventPricing): Map<string, number> {
	const deletionTimes = toDeletionTimes(events)

	// pair each sandbox's start with its delete
	const startTimes = new Map<string, number>()
	for (const { sandboxId, action, timestamp } of events) {
		if (startActions.has(action)) {
			startTimes.set(sandboxId, Date.parse(timestamp))
		}
	}
	return new Map(
		[...startTimes].map(([sandboxId, startTime]) => [
			sandboxId,
			estimateMaxCost(Math.max(0, (deletionTimes.get(sandboxId) ?? settledAt) - startTime)),
		]),
	)
}

// count settled and in-flight model usage with the runtime time, as a conservative upper bound
function toMeasuredUsage({ modelCostUsd, modelReservedUsd, runtimes }: MeasuredUsageOptions): MeasuredUsage {
	const { totalUsd } = toUsageCosts({ modelCostUsd, modelReservedUsd, runtimes })
	return { totalUpperBoundUsd: totalUsd, modelCostUsd, modelReservedUsd, runtimes }
}
