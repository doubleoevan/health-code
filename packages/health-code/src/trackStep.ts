import { type EventPayload, InspectionError, type InspectionEvent } from "./contracts.ts"
import { redactSecretsIn } from "./redactSecrets.ts"

// the status a finished step reports
export type StepStatus = "passed" | "failed" | "untested"

// the event sink, identity, label and work of one step, and the status its value reports
type TrackStepOptions<T> = {
	emit: (payload: EventPayload) => Promise<void>
	stepId: string
	label: string
	work: (stepId: string) => Promise<T>
	toStatus?: (value: T) => StepStatus
}

/**
 * Builds a redacted Inspection Event from a payload and its place in the timeline.
 */
export function toInspectionEvent(
	payload: EventPayload,
	{ inspectionId, sequence, upgradeId }: { inspectionId: string; sequence: number; upgradeId?: string },
): InspectionEvent {
	return redactSecretsIn<InspectionEvent>({
		...payload,
		version: 1,
		inspectionId,
		sequence,
		timestamp: new Date().toISOString(),
		...(upgradeId ? { upgradeId } : {}),
	})
}

/**
 * Builds the error for an event callback that failed.
 */
export function toEventDeliveryError(): InspectionError {
	return new InspectionError("event-delivery", "Inspection event callback failed")
}

/**
 * Emits a step's started event, performs its work and emits the finished event with its status.
 */
export async function trackStep<T>({ emit, stepId, label, work, toStatus }: TrackStepOptions<T>): Promise<T> {
	// bind the completion event to this step's start
	const start = Date.now()
	const finish = (status: StepStatus): Promise<void> =>
		emit({ type: "step.finished", stepId, status, summary: label, durationMs: Date.now() - start })
	let value: T
	try {
		// emit the start before executing the step
		await emit({ type: "step.started", stepId, label })
		value = await work(stepId)
	} catch (error) {
		// keep the work error when its failure event also cannot be delivered
		await finish("failed").catch(() => undefined)
		throw error
	}
	await finish(toStatus?.(value) ?? "passed")
	return value
}
