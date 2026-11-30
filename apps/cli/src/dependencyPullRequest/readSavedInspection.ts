import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import { inspectionReportFilename, inspectionSpendFilename } from "../checkRepository.ts"
import { parseJson } from "../parseJson.ts"
import { type InspectState, inspectStateSchema, stateFilename } from "./inspectPullRequest.ts"
import { limitReachedSchema, verdicts } from "./toPullRequestComment.ts"

// the fields of a saved Inspection Report that the comment, the status and the week's spend read
const checkSchema = z.object({
	status: z.enum(["passed", "failed", "untested"]),
	limitReached: limitReachedSchema.optional().catch(undefined),
})
const usageSchema = z.object({
	modelCostUsd: z.number().nonnegative(),
	modelReservedUsd: z.number().nonnegative().default(0),
	runtimes: z.array(z.object({ upperBoundUsd: z.number().nonnegative() })),
})
const reportSchema = z.object({
	limits: z.object({ maxCostUsd: z.number() }).optional(),
	limitReached: limitReachedSchema.optional().catch(undefined),
	runtimeUsage: usageSchema.optional(),
	upgrades: z.array(
		z.object({
			dependency: z.string(),
			to: z.string(),
			verdict: z.enum(verdicts),
			install: checkSchema,
			typecheck: checkSchema,
			tests: checkSchema,
			patches: z.array(z.unknown()),
			newDependencies: z.array(z.object({ name: z.string() })).default([]),
		}),
	),
})
export type SavedReport = z.infer<typeof reportSchema>
export type SavedUpgrade = SavedReport["upgrades"][number]
export type SavedUsage = z.infer<typeof usageSchema>

/**
 * Reads how far the inspect step got, with a missing or unreadable state file as an inspection that never started.
 */
export async function readState(output: string): Promise<InspectState> {
	const text = await readFile(join(output, stateFilename), "utf8").catch(() => "")
	const state = inspectStateSchema.safeParse(parseJson(text))
	return state.success ? state.data : { phase: "blocked" }
}

/**
 * Reads the fields of the saved Inspection Report that the comment, the status and the week's spend use.
 */
export async function readReport(output: string): Promise<SavedReport | undefined> {
	const text = await readFile(join(output, inspectionReportFilename), "utf8").catch(() => "")
	return reportSchema.safeParse(parseJson(text)).data
}

/**
 * Reads what the check recorded it spent, which survives an Inspection that threw or was killed.
 */
export async function readSpend(output: string): Promise<SavedUsage | undefined> {
	const text = await readFile(join(output, inspectionSpendFilename), "utf8").catch(() => "")
	return usageSchema.safeParse(parseJson(text)).data
}
