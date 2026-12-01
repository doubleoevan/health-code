import { randomUUID } from "node:crypto"
import { bounded } from "./boundOperation.ts"
import {
	type Baseline,
	type EventPayload,
	InspectionError,
	type InspectionEvent,
	type InspectionOptions,
	type Operation,
	SandboxUnavailableError,
	type Stage,
	type WithSandboxProvider,
} from "./contracts.ts"
import { type LimitReached, toLimitReached, toLimitReachedText } from "./limitReached.ts"
import { builtInLimits } from "./limitSettings.ts"
import { toInspectionWindow, toLimit } from "./readLimitSettings.ts"
import { InspectionPrompts } from "./readPrompt.ts"
import {
	type CheckStage,
	checkStageNames,
	toAffordable,
	toBaselineSizedLimit,
	toBaselineTimes,
} from "./sizeFromBaseline.ts"
import { type StepStatus, toEventDeliveryError, toInspectionEvent, trackStep } from "./trackStep.ts"

// the stages that each read a time limit
const stages: Stage[] = ["setup", "detect", "registry", "install", "typecheck", "tests"]

// the check stages whose own time limit ends the step without ending the inspection
const checkStages: ReadonlySet<Stage> = new Set(checkStageNames)

/**
 * Reports a check step that reached its own time limit before the inspection's.
 */
export class CheckTimeoutError extends InspectionError {
	readonly limitReached: LimitReached
	constructor(
		readonly stage: Stage,
		readonly limitMs: number,
	) {
		const limitReached = toLimitReached({ limit: stage as CheckStage, value: limitMs, ranMs: limitMs })
		super("check-timeout", toLimitReachedText(limitReached))
		this.limitReached = limitReached
		this.name = "CheckTimeoutError"
	}
}

/**
 * Reports an Agent Attempt that ended before a check: the attempt had less time left than the same Baseline step took.
 */
export class AttemptTimeoutError extends InspectionError {
	constructor() {
		super("deadline", "Inspection interrupted")
		this.name = "AttemptTimeoutError"
	}
}

// read each stage's limit, or its default, under the stage's limit ceiling
function toStageTimeouts(timeouts: Partial<Record<Stage, number>> = {}): Record<Stage, number> {
	return Object.fromEntries(stages.map((stage) => [stage, toLimit(stage, timeouts[stage])])) as Record<Stage, number>
}

/**
 * Returns the cleanup reserve: the teardown time kept for each possibly allocated runtime.
 */
export function toCleanupReserve(durationMs: number): number {
	return Math.min(builtInLimits.teardownMs, Math.max(1, Math.floor(durationMs / 4)))
}

type GroupOptions<T> = {
	stage: Stage
	label: string
	work: () => Promise<T>
	// the group's own window, by default the stage's remaining time
	windowMs?: number
}

export class InspectionContext {
	readonly id = randomUUID()
	readonly timeline: InspectionEvent[] = []
	readonly prompts: InspectionPrompts
	readonly started = Date.now()
	readonly cleanupMs: number
	end: number
	readonly maximum: number

	// the stage time limits, the Inspection's cost limit, the Patch size limit and each workspace report's limit
	private readonly timeouts: Record<Stage, number>
	readonly maxCostUsd: number
	readonly maxPatchBytes: number
	readonly maxWorkspaceReportBytes: number

	// the most the Baseline may grow the window to, unless the caller set the Inspection's time
	readonly sizedCeilingMs?: number
	private readonly hasCleanupReserve: boolean

	// the delivery failure, the open patch group, detection and setup windows and the running attempt's start and end
	private deliveryFailed = false
	private groupEnd?: number
	private detectionEnd?: number
	private setupStarted = this.started
	attemptEnd?: number
	attemptStarted?: number

	// how long each Baseline check took. a check inside an attempt needs that long left before it starts
	private baselineCheckMs: Partial<Record<CheckStage, number>> = {}

	// retain teardown and upgrade state for event delivery
	cleaningUp = false
	setupComplete = false
	upgradeId?: string
	constructor(
		readonly options: InspectionOptions & WithSandboxProvider,
		private readonly observe?: (event: InspectionEvent) => () => Promise<void>,
		{ hasCleanupReserve = false, hasModels = false }: { hasCleanupReserve?: boolean; hasModels?: boolean } = {},
	) {
		this.hasCleanupReserve = hasCleanupReserve
		this.prompts = new InspectionPrompts(options.prompts)

		// read the window and the most the Baseline may grow it to
		const limits = options.limits ?? {}
		const window = toInspectionWindow(limits, hasModels)
		const duration = window.durationMs
		this.sizedCeilingMs = window.sizedCeilingMs

		// read the cost, the upgrade count, the Patch and workspace report sizes and each stage's limit
		this.maxCostUsd = toLimit(hasModels ? "inspectionCost" : "inspectionCostWithoutModels", limits.maxCostUsd)
		this.maximum = limits.maxUpgrades ?? 6
		this.maxPatchBytes = toLimit("patchSize", limits.maxPatchBytes)
		this.maxWorkspaceReportBytes = toLimit("workspaceReportSize", limits.maxWorkspaceReportBytes)
		this.timeouts = toStageTimeouts(limits.timeouts)

		// validate the upgrade count before admitting work
		if (!Number.isSafeInteger(this.maximum) || this.maximum < 0) {
			throw new InspectionError("invalid-limits", "Invalid inspection limits")
		}

		// reserve a portion of the longest affordable window for cleanup
		const affordableMs = toAffordable({
			low: 0,
			high: Math.floor(duration),
			canAfford: (durationMs) => this.affords(durationMs),
		})
		this.cleanupMs = toCleanupReserve(affordableMs)
		this.end = this.started + affordableMs
	}

	// whether the sandbox budget pays for a window of this length, with teardown time when it is reserved
	private affords(durationMs: number): boolean {
		const cleanupReserveMs = this.hasCleanupReserve ? toCleanupReserve(durationMs) : 0
		const estimate = this.options.sandboxProvider.estimateMaxCost(durationMs + cleanupReserveMs)
		const budgetMicros = Math.floor(this.maxCostUsd * 1000000)
		return Number.isFinite(estimate) && estimate >= 0 && Math.ceil(estimate * 1000000) <= budgetMicros
	}

	/**
	 * Sizes each later check from the Baseline unless the caller set its limit, and returns the end the Baseline asks
	 * for: the larger of the window and eight times the Baseline's total, under the sized ceiling.
	 */
	finishBaseline(baseline: Baseline): number {
		const { longestMs, totalMs } = toBaselineTimes(baseline)
		this.baselineCheckMs = longestMs
		for (const [stage, measuredMs] of Object.entries(longestMs) as [CheckStage, number][]) {
			if (this.options.limits?.timeouts?.[stage] === undefined) {
				this.timeouts[stage] = toBaselineSizedLimit(stage, measuredMs)
			}
		}

		// keep a caller's own Inspection time unscaled
		if (this.sizedCeilingMs === undefined) {
			return this.end
		}
		const sizedEnd = Math.max(this.end, this.started + builtInLimits.inspectionScale * totalMs)
		return Math.min(this.started + this.sizedCeilingMs, sizedEnd)
	}

	/**
	 * Grows the Inspection's end toward `targetEnd` as far as `canAfford` accepts, by default as far as the sandbox
	 * budget pays.
	 */
	growWindow(targetEnd: number, canAfford = (end: number): boolean => this.affords(end - this.started)): void {
		this.end = toAffordable({ low: this.end, high: Math.max(this.end, Math.floor(targetEnd)), canAfford })
	}

	// the limit a stage's next step gets
	stageLimitMs(stage: Stage): number {
		return this.timeouts[stage]
	}

	// one run of the Final patch check: the sized install with its observer, the sized typecheck and one sized test run
	finalCheckRunMs(): number {
		return this.timeouts.install + builtInLimits.observerMs + this.timeouts.typecheck + this.timeouts.tests
	}

	// the Final patch check's own window: two runs, so a new failure gets its rerun
	finalCheckWindowMs(): number {
		return 2 * this.finalCheckRunMs()
	}

	// keep at least `windowMs` from now in the open group, inside the inspection's own window
	extendGroup(windowMs: number): void {
		if (this.groupEnd === undefined) {
			return
		}

		// move the end later, never earlier
		const extendedEnd = Date.now() + Math.min(windowMs, this.end - Date.now() - this.cleanupMs)
		this.groupEnd = Math.max(this.groupEnd, extendedEnd)
	}
	cleanupWindow(): number {
		const remaining = this.end - Date.now()
		return remaining > 0 ? Math.min(this.cleanupMs, remaining) : this.cleanupMs
	}

	/**
	 * Gives a credential session's close the time its opening gets, while keeping the cleanup reserve, so a gateway at
	 * its policy wait can still confirm the credential's removal.
	 */
	credentialCloseWindow(): number {
		return Math.max(
			this.cleanupWindow(),
			Math.min(builtInLimits.credentialSessionMs, this.end - Date.now() - this.cleanupMs),
		)
	}

	// Give the replacement checkout fresh stage deadlines within the original inspection window.
	restartSetup(): void {
		this.setupStarted = Date.now()
		this.setupComplete = false
		this.detectionEnd = undefined
	}

	// share the detection deadline across detection operations
	operation(stage: Stage): Operation {
		if (stage === "detect") {
			this.detectionEnd ??= Date.now() + this.timeouts.detect
		}
		return {
			timeoutMs: Math.min(
				this.timeouts[stage],
				stage === "detect" ? (this.detectionEnd ?? this.end) - Date.now() : Infinity,
				stage === "setup" && !this.setupComplete ? this.setupStarted + this.timeouts.setup - Date.now() : Infinity,
				this.remainingInspectionMs(checkStages.has(stage)),
			),
			signal: this.options.signal,
		}
	}

	// the milliseconds left before the patch group, the attempt or the inspection ends. a check keeps its Baseline-sized limit
	// inside an attempt. the attempt ends after the check when its own time is gone
	private remainingInspectionMs(isCheck = false): number {
		return Math.min(
			(this.groupEnd ?? Infinity) - Date.now(),
			(isCheck ? this.end : (this.attemptEnd ?? this.end)) - Date.now(),
			this.end - Date.now() - this.cleanupMs,
		)
	}
	async emit(payload: EventPayload): Promise<void> {
		const previous = this.timeline.at(-1)?.type
		if (previous === "inspection.finished" || previous === "inspection.failed") {
			return
		}
		const event = toInspectionEvent(payload, {
			inspectionId: this.id,
			sequence: this.timeline.length + 1,
			upgradeId: this.upgradeId,
		})
		this.timeline.push(event)

		// deliver the event after appending it to the timeline
		const callback = this.observe?.(event) ?? (() => this.options.onEvent?.(structuredClone(event)))
		await this.deliver(callback)
	}
	assertActive(): void {
		if (this.deliveryFailed) {
			throw toEventDeliveryError()
		}

		// surface caller cancellation before the next operation
		if (this.options.signal?.aborted) {
			throw new InspectionError("cancelled", "Inspection interrupted")
		}
	}
	async deliver(callback: () => void | Promise<void>): Promise<void> {
		if (this.deliveryFailed || (!this.options.onEvent && !this.observe)) {
			return
		}

		// bound event delivery by the remaining inspection window
		try {
			const remaining = this.end - Date.now() - (this.cleaningUp ? 0 : this.cleanupMs)
			await bounded(async () => callback(), {
				timeoutMs: Math.min(builtInLimits.eventDeliveryMs, remaining),
				signal: this.cleaningUp ? undefined : this.options.signal,
			})
		} catch (error) {
			// preserve cancellation and flag other delivery failures
			if (this.options.signal?.aborted && error instanceof InspectionError && error.code === "cancelled") {
				throw error
			}
			this.deliveryFailed = true
			throw toEventDeliveryError()
		}
	}

	/**
	 * Applies a shared deadline to a group of inspection operations.
	 */
	async group<T>({ stage, label, work, windowMs = this.operation(stage).timeoutMs }: GroupOptions<T>): Promise<T> {
		// restrict nested work to the enclosing group's deadline
		const enclosingGroupEnd = this.groupEnd
		this.groupEnd = Date.now() + Math.min(windowMs, this.remainingInspectionMs())
		try {
			return await this.track(label, async () => {
				const result = await work()
				this.assertActive()

				// recheck the group deadline after its work returns
				if (this.operation(stage).timeoutMs <= 0) {
					throw new InspectionError("deadline", "Patch verification deadline reached")
				}
				return result
			})
		} finally {
			// restore the enclosing deadline when the group exits
			this.groupEnd = enclosingGroupEnd
		}
	}

	// track each stage with a bounded operation. a check stage that reaches its own limit resolves through onCheckTimeout
	async step<T>(
		stage: Stage,
		label: string,
		work: (options: Operation, stepId: string) => Promise<T>,
		status?: (value: T) => StepStatus,
		onCheckTimeout?: (error: CheckTimeoutError) => T,
	): Promise<T> {
		// end the attempt before a check its remaining time cannot hold
		const attemptRemainingMs = (this.attemptEnd ?? Infinity) - Date.now()
		if (checkStages.has(stage) && attemptRemainingMs < Math.max(1, this.baselineCheckMs[stage as CheckStage] ?? 0)) {
			throw new AttemptTimeoutError()
		}
		return this.track(
			label,
			async (stepId) => {
				// name the check's own limit when it ends before the inspection window
				const operation = this.operation(stage)
				const limitMs = this.timeouts[stage]
				const isCheckLimited = checkStages.has(stage) && limitMs < this.remainingInspectionMs(true)
				const toTimeoutError = isCheckLimited ? () => new CheckTimeoutError(stage, limitMs) : undefined

				// keep the started work so a timed-out step can wait for it
				let pendingWork: Promise<T> | undefined
				const startWork = (signal: AbortSignal): Promise<T> => {
					pendingWork = work({ ...operation, signal }, stepId)
					return pendingWork
				}

				// give an install's observer its own time after the command. the command stops at the install's limit
				const observerMs = stage === "install" ? builtInLimits.observerMs : 0
				const boundMs = Math.min(operation.timeoutMs + observerMs, this.remainingInspectionMs(true))
				const stepBound = { ...operation, timeoutMs: Math.max(operation.timeoutMs, boundMs) }

				// record a timed-out check step through its handler and rethrow everything else
				try {
					return await bounded(startWork, stepBound, toTimeoutError)
				} catch (error) {
					if (!onCheckTimeout || !(error instanceof CheckTimeoutError)) {
						throw error
					}

					// wait for the sandbox to end the abandoned command and free itself for the next check. keep a lost sandbox for recovery
					const settledWork = pendingWork?.catch((lateError: unknown) => {
						if (lateError instanceof SandboxUnavailableError) {
							throw lateError
						}
					})
					await bounded(async () => settledWork, {
						timeoutMs: this.remainingInspectionMs(),
						signal: this.options.signal,
					})
					return onCheckTimeout(error)
				}
			},
			status,
		)
	}
	private async track<T>(
		label: string,
		work: (stepId: string) => Promise<T>,
		toStatus?: (value: T) => StepStatus,
	): Promise<T> {
		this.assertActive()
		const stepId = String(this.timeline.length + 1)
		const emit = (payload: EventPayload): Promise<void> => this.emit(payload)
		const value = await trackStep({ emit, stepId, label, work, toStatus })

		// enforce the outer deadline after the result is published
		this.assertActive()
		if (this.groupEnd && Date.now() >= this.groupEnd) {
			throw new InspectionError("deadline", "Patch verification deadline reached")
		}
		return value
	}
}

export function rethrowInspectionFailure(error: unknown, context: InspectionContext): void {
	context.assertActive()
	if (error instanceof InspectionError && ["cancelled", "event-delivery"].includes(error.code)) {
		throw error
	}
}
