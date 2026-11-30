import type { AgentRole } from "../agentContracts.ts"
import { AttemptTimeoutError, type InspectionContext } from "../collectEvents.ts"
import { InspectionError } from "../contracts.ts"
import type { ModelInspection } from "../inspection/inspectModels.ts"
import { LimitReachedError, toLimitReached } from "../limitReached.ts"
import { agentLimits, type attemptBudget } from "../models/modelBudget.ts"

// the stop reason when the attempt's turn, time or cost limit ends it
const toAttemptLimitReason = (role: AgentRole): string =>
	`No verified ${role === "repair" ? "repair" : "feature adoption"} within the attempt limits`

type ToAttemptLimitErrorOptions = {
	error: unknown
	context: InspectionContext
	role: AgentRole
}

/**
 * Names the attempt's time limit for a deadline that came from the attempt while the Inspection still had time.
 */
export function toAttemptLimitError({ error, context, role }: ToAttemptLimitErrorOptions): unknown {
	const now = Date.now()
	const hasAttemptEnded =
		context.attemptEnd !== undefined && (now >= context.attemptEnd || error instanceof AttemptTimeoutError)

	// keep the Inspection's own deadline when it passed too
	const hasAttemptEndedFirst = hasAttemptEnded && now < context.end
	return error instanceof InspectionError && error.code === "deadline" && hasAttemptEndedFirst
		? toAttemptTimeLimitError(context, role)
		: error
}

/**
 * Names the attempt's own time or cost limit for a model ceiling the attempt set, and its time limit for a deadline.
 */
export function toTurnError({
	error,
	modelInspection,
	context,
	role,
	budget,
}: {
	error: unknown
	modelInspection: ModelInspection
	context: InspectionContext
	role: AgentRole
	budget: ReturnType<typeof attemptBudget>
}): unknown {
	// name the attempt's time limit when the model ceiling arrives after its end
	const isModelCeiling = error instanceof InspectionError && error.code === "model-budget"
	if (isModelCeiling && Date.now() >= budget.end) {
		return toAttemptTimeLimitError(context, role)
	}

	// name the attempt's cost limit when the attempt's budget ran out before the Inspection's
	if (isModelCeiling && budget.remainingMicros < modelInspection.ledger.remainingMicros) {
		const limit = role === "repair" ? "repairCost" : "adoptionCost"
		const limitUsd = agentLimits(role, modelInspection.options.limits).maxCostUsd
		const ranMs = Date.now() - (context.attemptStarted ?? Date.now())
		return new LimitReachedError(toLimitReached({ limit, value: limitUsd, ranMs }), toAttemptLimitReason(role))
	}
	return toAttemptLimitError({ error, context, role })
}

/**
 * Names the attempt's time limit when its time ran out with turns left, and its turn limit after its last turn.
 */
export function toAttemptEndError({
	modelInspection,
	context,
	role,
	budget,
}: {
	modelInspection: ModelInspection
	context: InspectionContext
	role: AgentRole
	budget: ReturnType<typeof attemptBudget>
}): LimitReachedError {
	// name the time limit when turns were left
	if (budget.turns > 0) {
		return toAttemptTimeLimitError(context, role)
	}

	// name the turn limit after the attempt's last turn
	const limit = role === "repair" ? "repairTurns" : "adoptionTurns"
	const turnLimit = agentLimits(role, modelInspection.options.limits).maxTurns
	const ranMs = Date.now() - (context.attemptStarted ?? Date.now())
	return new LimitReachedError(toLimitReached({ limit, value: turnLimit, ranMs }), toAttemptLimitReason(role))
}

// name the attempt's own time limit, with how long the attempt ran
function toAttemptTimeLimitError(context: InspectionContext, role: AgentRole): LimitReachedError {
	const attemptStartedAt = context.attemptStarted ?? Date.now()
	const limit = role === "repair" ? "repairTime" : "adoptionTime"
	const limitMs = Math.round(((context.attemptEnd ?? attemptStartedAt) - attemptStartedAt) / 1000) * 1000
	return new LimitReachedError(
		toLimitReached({ limit, value: limitMs, ranMs: Date.now() - attemptStartedAt }),
		toAttemptLimitReason(role),
	)
}
