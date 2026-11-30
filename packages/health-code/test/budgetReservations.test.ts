import assert from "node:assert/strict"
import { test } from "node:test"
import type { ModelReply } from "../src/agentContracts.ts"
import { InspectionContext } from "../src/collectEvents.ts"
import { createFakeSandboxProvider, InspectionError, readLimitValues, readModelLimits } from "../src/index.ts"
import { builtInLimits } from "../src/limitSettings.ts"
import {
	attemptBudget,
	type ModelSpendLedger,
	paidRequest,
	requestOverheadBytes,
	reserveCost,
} from "../src/models/modelBudget.ts"
import { editToolBytes } from "../src/patches/proposeEdits.ts"

test("budget admission considers turns, elapsed time, cancellation and both cost ceilings before dispatch", async () => {
	// price a fixture response against separate role and inspection balances
	const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, maxInputTokens: 4096 }
	const reply: ModelReply = { modelId: "fixture", text: "ok", inputTokens: 10, outputTokens: 3 }
	let calls = 0
	const ledger: ModelSpendLedger = { end: Date.now() + 60000, remainingMicros: 4000, usage: [] }
	const role = attemptBudget("repair", { agent: { repair: { maxTurns: 2, maxCostUsd: 0.003, maxDurationMs: 30000 } } })
	const request = {
		ledger,
		attempt: role,
		role: "repair" as const,
		step: "repair",
		modelId: "fixture",
		prompt: "x",
		output: 4,
		pricing,
		send: async (): Promise<ModelReply> => {
			calls++
			return reply
		},
	}

	// settle the first turn from its reported token usage
	await paidRequest(request)
	assert.equal(ledger.remainingMicros, 3984)
	assert.equal(role.remainingMicros, 2984)
	assert.equal(role.turns, 1)

	// reject expired attempts and exhausted balances before dispatch
	await assert.rejects(paidRequest({ ...request, attempt: { ...role, end: Date.now() - 1 } }))
	await assert.rejects(paidRequest({ ...request, attempt: { ...role, remainingMicros: 0 } }))
	await assert.rejects(paidRequest({ ...request, ledger: { ...ledger, remainingMicros: 0 } }))
	assert.equal(calls, 1)

	// consume the last turn and reject a third request
	await paidRequest(request)
	await assert.rejects(paidRequest(request))
	assert.equal(calls, 2)

	// check that cancellation preserves the remaining budget
	const before = ledger.remainingMicros
	await assert.rejects(paidRequest({ ...request, attempt: undefined, signal: AbortSignal.abort() }))
	assert.equal(calls, 2)
	assert.equal(ledger.remainingMicros, before)
})

test("prompt history distinguishes refused, failed, repeated and cancelled dispatches", async () => {
	const context = new InspectionContext({
		repositoryUrl: "https://github.com/example/project",
		sandboxProvider: createFakeSandboxProvider({ commit: "", commands: [] }),
	})
	const request = {
		context,
		ledger: { end: Date.now() + 60000, remainingMicros: 100000, usage: [] },
		role: "repair" as const,
		modelId: "fixture",
		step: "probe",
		verification: true,
		prompt: context.prompts.template("verifyCredential").body,
		output: 1,
		pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, maxInputTokens: 2048 },
		send: async (): Promise<ModelReply> => {
			throw Error("provider failed after dispatch")
		},
	}

	// Pre-dispatch refusals and requests cancelled before admission consume no template.
	await assert.rejects(paidRequest({ ...request, signal: AbortSignal.abort() }))
	await assert.rejects(
		paidRequest({
			...request,
			execution: "modelRequestSandbox",
			send: async () => {
				throw new InspectionError("credential-binding", "route refused")
			},
		}),
	)
	assert.deepEqual(context.prompts.references.model, [])

	// Keep the failed probe once, even when the caller retries it.
	await assert.rejects(paidRequest(request))
	await assert.rejects(paidRequest(request))
	assert.deepEqual(context.prompts.references.model, [context.prompts.template("verifyCredential").reference])
})

test("a full adoption turn at the site's defaults fits inside the site's $5 adoption limit", async () => {
	const { siteAdoptionCost } = readLimitValues({}, ["siteAdoptionCost"])
	assert.equal(siteAdoptionCost, 5)

	// fill the role's whole input bound for the default model and any other model
	for (const modelId of ["claude-opus-5-5", "fixture-model"]) {
		const pricing = readModelLimits({}, "featureAdoption", modelId)
		const attempt = attemptBudget("featureAdoption", { agent: { featureAdoption: { maxCostUsd: siteAdoptionCost } } })
		const ledger: ModelSpendLedger = { end: Date.now() + 60000, remainingMicros: 25e6, usage: [] }
		const reply: ModelReply = { modelId, text: "ok", inputTokens: 10, outputTokens: 3 }
		await paidRequest({
			ledger,
			attempt,
			role: "featureAdoption",
			step: "featureAdoption",
			modelId,
			pricing,
			prompt: "x".repeat(pricing.maxInputTokens - requestOverheadBytes - editToolBytes),
			toolBytes: editToolBytes,
			output: builtInLimits.agentReplyTokens,
			send: async () => reply,
		})
		assert.equal(ledger.usage[0]?.costUsd !== undefined, true, modelId)
	}
})

test("a 600,000 byte prompt at $4 and $20 reserves its measured bound and a 32,000 token reply", () => {
	const pricing = { maxInputTokens: 1_000_000, inputUsdPerMillion: 4, outputUsdPerMillion: 20 }
	const prompt = "x".repeat(600_000)
	const reserve = reserveCost({ pricing, prompt, toolBytes: editToolBytes, output: builtInLimits.agentReplyTokens })

	// reserve the prompt's bytes, the tools and the framing allowance, never the role's whole bound
	assert.equal(reserve, Math.ceil((600_000 + requestOverheadBytes + editToolBytes) * 4 + 32_000 * 20))
	assert.ok(reserve > 3.04e6 && reserve < 3.1e6, String(reserve))
})

test("each role's turn reserves at its own price", () => {
	const adoption = { maxInputTokens: 200_000, inputUsdPerMillion: 2, outputUsdPerMillion: 50 }
	const repair = { ...adoption, inputUsdPerMillion: 10 }

	// reserve each role's turn at its own price
	const turn = { prompt: "x".repeat(10_000), output: builtInLimits.agentReplyTokens }
	const bound = 10_000 + requestOverheadBytes
	assert.equal(reserveCost({ ...turn, pricing: adoption }), Math.ceil(bound * 2 + 32_000 * 50))
	assert.equal(reserveCost({ ...turn, pricing: repair }), Math.ceil(bound * 10 + 32_000 * 50))
})

test("a model call's reservation is reported before the call returns", async () => {
	const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2, maxInputTokens: 4096 }
	const reported: (number | undefined)[] = []
	const ledger: ModelSpendLedger = {
		remainingMicros: 15e6,
		end: Date.now() + 60000,
		usage: [],
		onUsage: () => reported.push(ledger.usage[0]?.reservedUsd),
	}

	// read what the caller saw while the call was in flight
	let inFlight: (number | undefined)[] = []
	await paidRequest({
		ledger,
		role: "releaseSummary",
		step: "summary",
		modelId: "fixture",
		pricing,
		prompt: "hello",
		output: 64,
		send: async () => {
			inFlight = [...reported]
			return { text: "done", modelId: "fixture", inputTokens: 1, outputTokens: 1 }
		},
	})
	assert.equal(inFlight.length, 1)
	assert.ok((inFlight[0] ?? 0) > 0)
	assert.equal(reported.length, 2)
})
