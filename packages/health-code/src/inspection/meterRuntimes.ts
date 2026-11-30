import type { ModelUsage } from "../agentContracts.ts"
import type { RuntimeCharge, RuntimeUsage } from "../models/modelRequestSandbox.ts"

type Lifetime = {
	resource: RuntimeCharge["resource"]
	id: string
	start: number
	end?: number
	reservedUpperBoundUsd?: number
	quote: (ms: number) => number
}

export class RuntimeMeter {
	private allocations: Lifetime[] = []
	start(
		resource: Lifetime["resource"],
		id: string,
		quote: Lifetime["quote"],
		reservedUpperBoundUsd?: number,
	): { id: string } {
		const lifetime = { resource, id, quote, reservedUpperBoundUsd, start: performance.now() }
		this.allocations.push(lifetime)
		return lifetime
	}

	/**
	 * Returns the extra reservation the open runtimes need to run until `until`, a time in epoch milliseconds.
	 */
	toExtensionUsd(until: number): number {
		return this.toExtensions(until).reduce((sum, item) => sum + item.extraUsd, 0)
	}

	// raise each open runtime's reservedUsd upper bound to run until `until`
	extend(until: number): void {
		for (const { lifetime, boundUsd } of this.toExtensions(until)) {
			lifetime.reservedUpperBoundUsd = boundUsd
		}
	}

	// price each open runtime's life to `until`. a price that is not a number cannot be reserved
	private toExtensions(until: number): { lifetime: Lifetime; boundUsd: number; extraUsd: number }[] {
		const now = performance.now()
		const openLifetimes = this.allocations.filter(
			(item) => item.end === undefined && item.reservedUpperBoundUsd !== undefined,
		)
		return openLifetimes.map((lifetime) => {
			// add what each lifetime's quote passes its reservation
			const reservedUsd = lifetime.reservedUpperBoundUsd ?? 0
			const boundUsd = lifetime.quote(Math.ceil(now - lifetime.start + until - Date.now()))
			const extraUsd = Number.isFinite(boundUsd) ? Math.max(0, boundUsd - reservedUsd) : Infinity
			return { lifetime, boundUsd: Math.max(boundUsd, reservedUsd), extraUsd }
		})
	}

	// End metering only when deletion has been acknowledged.
	deleted(id: string): void {
		const allocation = this.allocations.find((item) => item.id === id && item.end === undefined)
		if (allocation) {
			allocation.end = performance.now()
		}
	}

	// Use one wall-clock cutoff for all outstanding allocations.
	snapshot(receipts: ModelUsage[]): RuntimeUsage {
		const cutoff = performance.now()
		const usageAsOf = new Date().toISOString()
		const runtimes = this.allocations.map(({ resource, id, start, end, quote, reservedUpperBoundUsd }) => {
			const durationMs = Math.ceil(Math.max(0, (end ?? cutoff) - start))
			return {
				resource,
				id,
				durationMs,
				upperBoundUsd: quote(durationMs),
				deleted: end !== undefined,
				...(end === undefined ? { reservedUpperBoundUsd } : {}),
			}
		})

		// Add independent rounded runtime quotes and each model receipt exactly once.
		const modelCostUsd = receipts.reduce((sum, item) => sum + (item.costUsd ?? 0), 0)
		const modelReservedUsd = receipts.reduce((sum, item) => sum + (item.reservedUsd ?? 0), 0)
		const { totalUsd } = toUsageCosts({ modelCostUsd, modelReservedUsd, runtimes })
		return {
			runtimes,
			modelCostUsd,
			modelReservedUsd,
			usageAsOf,
			...(runtimes.every((item) => item.deleted) ? { totalUpperBoundUsd: totalUsd } : {}),
		}
	}
}

// the charges a runtime usage records: the model cost, the cost held for model calls in flight and each runtime's bound
type CostedUsage = Pick<RuntimeUsage, "modelCostUsd" | "modelReservedUsd"> & {
	runtimes: Pick<RuntimeCharge, "upperBoundUsd">[]
}

/**
 * Sums a usage into its model cost with the cost held for calls in flight, its sandbox cost bound and their total.
 */
export function toUsageCosts(usage: CostedUsage): { modelUsd: number; sandboxUsd: number; totalUsd: number } {
	const modelUsd = usage.modelCostUsd + usage.modelReservedUsd
	const sandboxUsd = usage.runtimes.reduce((sum, runtime) => sum + runtime.upperBoundUsd, 0)
	return { modelUsd, sandboxUsd, totalUsd: modelUsd + sandboxUsd }
}
