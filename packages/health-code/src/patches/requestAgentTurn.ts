import { type AgentRole, agentRoleLabels } from "../agentContracts.ts"
import { bounded } from "../boundOperation.ts"
import { InspectionError } from "../contracts.ts"
import type { ModelInspection } from "../inspection/inspectModels.ts"
import { builtInLimits } from "../limitSettings.ts"
import { type attemptBudget, paidRequest } from "../models/modelBudget.ts"
import { editToolBytes } from "./proposeEdits.ts"
import type { PatchEvidence } from "./verifyCandidate.ts"

export async function requestAgentTurn({
	modelInspection,
	evidence,
	role,
	prompt,
	started,
	budget,
}: {
	modelInspection: ModelInspection
	evidence: PatchEvidence
	role: AgentRole
	prompt: string
	started: boolean
	budget: ReturnType<typeof attemptBudget>
}): Promise<string> {
	// require the provider's scoped credential capability
	const { context, sandbox } = evidence
	const provider = context.options.sandboxProvider
	if (!provider.openCredentialSession) {
		throw new InspectionError("credential-binding", "Provider lacks a verified credential capability")
	}
	const route = modelInspection.options.models[role]

	// cap verification and generation by the attempt and inspection deadlines
	const operation = {
		timeoutMs: Math.max(
			1,
			Math.min(builtInLimits.credentialSessionMs, budget.end - Date.now(), modelInspection.ledger.end - Date.now()),
		),
		signal: context.options.signal,
		cleanupDeadline: context.end,
	}
	const open = provider.openCredentialSession.bind(provider)
	const session = await bounded((signal) => open(sandbox, route, { ...operation, signal }), operation)

	try {
		// reserve a single-token credential probe before announcing startup
		await paidRequest({
			ledger: modelInspection.ledger,
			context,
			role,
			step: "verify credential",
			modelId: route.modelId,
			pricing: route.pricing,
			prompt: context.prompts.template("verifyCredential").body,
			output: 1,
			signal: operation.signal,
			send: (op) => session.verify(op),
			attempt: budget,
			verification: true,
		})
		if (!started) {
			await modelInspection.emitAgentStarted(context, sandbox)
		}

		// charge the full model turn against the same attempt budget
		return await context.step("setup", agentRoleLabels[role], (step) =>
			paidRequest({
				ledger: modelInspection.ledger,
				context,
				attempt: budget,
				role,
				step: role,
				modelId: route.modelId,
				pricing: route.pricing,
				prompt,
				output: builtInLimits.agentReplyTokens,
				toolBytes: editToolBytes,
				signal: step.signal,
				send: (op) => session.generate(prompt, op),
			}),
		)
	} finally {
		const cleanup = { timeoutMs: context.credentialCloseWindow() }
		await bounded((signal) => session.close({ ...cleanup, signal }), cleanup)
	}
}
