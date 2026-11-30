import { generateText } from "ai"
import type { InspectionContext } from "../collectEvents.ts"
import { InspectionError } from "../contracts.ts"
import { builtInLimits } from "../limitSettings.ts"
import { buildPrompt, maxEvidenceBytes, parseAnswer } from "../models/buildPrompt.ts"
import { paidRequest, requestOverheadBytes, reserveCost } from "../models/modelBudget.ts"
import type { ModelRequestSandboxEvent } from "../models/modelRequestSandbox.ts"
import type { ModelInspection } from "./inspectModels.ts"

export async function requestHostModel({
	modelInspection,
	role,
	evidence,
	context,
}: {
	modelInspection: ModelInspection
	role: "releaseSummary" | "featureMatch"
	evidence: unknown
	context: InspectionContext
}): Promise<unknown> {
	const configured = modelInspection.options.models[role]
	const { pricing } = configured

	// build a bounded prompt for the selected host role
	const maxBytes = pricing.maxInputTokens - requestOverheadBytes
	const prompt = await fitReleaseNotes({
		build: (fittedEvidence) => buildPrompt(role, fittedEvidence, context.prompts),
		evidence,
		maxBytes,
	})
	const output = builtInLimits.callerReplyTokens
	const reserve = reserveCost({ pricing, prompt, output })
	if (modelInspection.modelRequestSandbox && "credential" in configured) {
		const modelRequestSandbox = modelInspection.modelRequestSandbox
		await modelRequestSandbox.ready({
			context,
			ledger: modelInspection.ledger,
			requestMicros: reserve,
			start: async (name) => {
				const options = modelInspection.options
				if (options.callerModelExecution !== "modelRequestSandbox") {
					throw new InspectionError("model-request-sandbox", "Invalid model request sandbox configuration")
				}
				const event: ModelRequestSandboxEvent = {
					version: 2,
					type: "sandbox.event",
					action: "model-request-sandbox-started",
					sandboxId: name,
					inspectionId: context.id,
					sequence: modelInspection.timeline.length + 1,
					timestamp: new Date().toISOString(),
					detail:
						"Model request sandbox started. The sandbox provider supplies the model key. This machine doesn’t need it.",
				}
				modelInspection.timeline.push(event)
				await context.deliver(() => options.onEvent?.(structuredClone(event)))
			},
			route: configured,
			allocated: (name, reservedUsd) =>
				modelInspection.meter.start(
					"modelRequestSandbox",
					name,
					(ms) => modelRequestSandbox.provider.estimateMaxCost(ms),
					reservedUsd,
				),
		})
	}
	const text = await context.step("setup", role, (operation) =>
		paidRequest({
			ledger: modelInspection.ledger,
			context,
			execution: modelInspection.modelRequestSandbox ? "modelRequestSandbox" : undefined,
			role,
			step: role,
			pricing,
			modelId: "model" in configured ? configured.model.modelId : configured.modelId,
			prompt,
			output,
			signal: operation.signal,
			send: async (budget, telemetry) => {
				if ("credential" in configured && modelInspection.modelRequestSandbox) {
					return modelInspection.modelRequestSandbox.send({ role, route: configured, prompt, output }, budget)
				}
				if (!("model" in configured)) {
					throw new InspectionError("invalid-model", "Missing caller model")
				}

				// Dispatch local handles through the caller’s model client.
				const { model } = configured
				const reply = await generateText({
					model,
					prompt,
					maxRetries: 0,
					maxOutputTokens: output,
					abortSignal: budget.signal,
					telemetry,
				})
				return {
					text: reply.text,
					modelId: model.modelId,
					inputTokens: reply.usage.inputTokens,
					outputTokens: reply.usage.outputTokens,
					requestId: reply.response.id,
				}
			},
		}),
	)
	return parseAnswer(text)
}

// omit release notes from the end until the prompt fits its input bound
async function fitReleaseNotes({
	build,
	evidence,
	maxBytes,
}: {
	build: (evidence: unknown) => Promise<string>
	evidence: unknown
	maxBytes: number
}): Promise<string> {
	// read the notes from evidence that has them
	const limit = Math.min(maxBytes, maxEvidenceBytes)
	const releaseEvidence = (evidence ?? {}) as { notes?: unknown }
	const notes: unknown[] = Array.isArray(releaseEvidence.notes) ? releaseEvidence.notes : []
	let prompt = await build(evidence)

	// report the omission to the model alongside the remaining notes
	for (let noteCount = notes.length - 1; noteCount >= 0 && Buffer.byteLength(prompt) > limit; noteCount--) {
		const omittedNoteCount = notes.length - noteCount
		prompt = await build({ ...releaseEvidence, notes: notes.slice(0, noteCount), omittedNoteCount })
	}
	return prompt
}
