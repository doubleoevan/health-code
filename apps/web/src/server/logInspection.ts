import { type InspectionError, toUsageCosts } from "health-code"

// the grammar a logged name, code or request identifier must match. anything else is left out
const loggedTextGrammar = /^[\w.:-]{1,128}$/

/**
 * Logs one unexpected request error as a JSON line: the method, the route pattern, the error's name and typed code,
 * and the request's own identifier. It never logs the message, the body, the query or any other header.
 */
export function logRequestError(input: { method: string; route: string; error: unknown; requestId?: string }): void {
	const { error } = input
	const name = error instanceof Error ? error.name : typeof error
	const code = (error as { code?: unknown } | null)?.code
	console.error(
		JSON.stringify({
			event: "request-error",
			method: input.method,
			route: input.route,
			error: loggedTextGrammar.test(name) ? name : "Error",
			code: typeof code === "string" && loggedTextGrammar.test(code) ? code : null,
			requestId: input.requestId && loggedTextGrammar.test(input.requestId) ? input.requestId : null,
		}),
	)
}

export function logInspection(input: {
	row: { id: string; repositoryUrl: string }
	state: "failed" | "stopped" | "complete" | "interrupted"
	durationMs: number
	upgrades?: { verdict?: string }[]
	usage?: InspectionError["runtimeUsage"]
}): void {
	// Summarize verdicts in the terminal log without loading command output.
	const counts: Record<string, number> = {}
	for (const upgrade of input.upgrades ?? []) {
		const verdict = upgrade.verdict ?? "Unavailable"
		counts[verdict] = (counts[verdict] ?? 0) + 1
	}

	// Restrict terminal records to public identity and bounded accounting evidence.
	const { usage } = input
	console.info(
		JSON.stringify({
			id: input.row.id,
			repo: input.row.repositoryUrl,
			state: input.state,
			durationMs: input.durationMs,
			verdicts: counts,
			modelCostUsd: usage?.modelCostUsd ?? null,
			modelReservedUsd: usage?.modelReservedUsd ?? null,
			sandboxUpperBoundUsd: usage ? toUsageCosts(usage).sandboxUsd : null,
			totalUpperBoundUsd: usage?.totalUpperBoundUsd ?? null,
		}),
	)
}
