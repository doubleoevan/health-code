import type { Baseline } from "./contracts.ts"
import { builtInLimits, limitSettings } from "./limitSettings.ts"

export type CheckStage = "install" | "typecheck" | "tests"

// the Baseline checks in the order they run
export const checkStageNames: readonly CheckStage[] = ["install", "typecheck", "tests"]

/**
 * Returns the longest run of each Baseline check and the total of every run: install, typecheck and each test run.
 */
export function toBaselineTimes(baseline: Baseline): {
	longestMs: Partial<Record<CheckStage, number>>
	totalMs: number
} {
	const longestMs: Partial<Record<CheckStage, number>> = {}
	let totalMs = 0

	// read each run from the check's evidence, a retried install or a second test run included
	for (const stage of checkStageNames) {
		const durations = baseline[stage].evidence.map((item) => item.durationMs).filter(Number.isFinite)

		// size from the longest run and count every run in the total
		if (durations.length) {
			longestMs[stage] = Math.max(...durations)
			totalMs += durations.reduce((sum, durationMs) => sum + durationMs, 0)
		}
	}
	return { longestMs, totalMs }
}

/**
 * Returns a later check's Baseline-sized limit: the larger of its Baseline-sized floor and five times the same Baseline
 * step, under the step's limit ceiling.
 */
export function toBaselineSizedLimit(stage: CheckStage, baselineMs: number): number {
	const sizedLimitMs = Math.max(builtInLimits.baselineSizedFloorMs[stage], builtInLimits.checkScale * baselineMs)
	return Math.min(sizedLimitMs, limitSettings[stage].ceiling)
}

type ToAffordableOptions = {
	low: number
	high: number
	canAfford: (value: number) => boolean
}

/**
 * Returns the largest whole value from `low` to `high` that `canAfford` accepts, given that `low` is affordable and a
 * larger value never costs less.
 */
export function toAffordable({ low, high, canAfford }: ToAffordableOptions): number {
	let accepted = low
	let ceiling = high

	// halve the gap between the largest accepted value and the smallest rejected one
	while (accepted < ceiling) {
		const middle = Math.ceil((accepted + ceiling) / 2)

		// keep an affordable middle, or search below it
		if (canAfford(middle)) {
			accepted = middle
		} else {
			ceiling = middle - 1
		}
	}
	return accepted
}
