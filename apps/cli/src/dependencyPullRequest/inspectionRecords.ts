import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import { parseJson } from "../parseJson.ts"
import { UserError } from "../userError.ts"
import { type GithubClient, readProperty } from "./githubClient.ts"

// the result a finished inspection leaves for a later head of the same pull request
const inspectionOutcomeSchema = z.object({
	state: z.enum(["success", "failure", "error"]),
	description: z.string().max(140),
	repairPullRequest: z.number().int().positive().optional(),
})
export type InspectionOutcome = z.infer<typeof inspectionOutcomeSchema>

// the record that one dependency and version was inspected in this repository
const inspectionRecordSchema = z.object({
	dependency: z.string(),
	to: z.string(),
	pullRequest: z.number(),
	startedAt: z.string(),
	runId: z.string().optional(),
	status: inspectionOutcomeSchema.optional(),
})
export type InspectionRecord = z.infer<typeof inspectionRecordSchema>

// one inspection's cost, in a reference of its own. github accepts a non-fast-forward update outside branches
const spendRecordSchema = z.object({ usd: z.number().nonnegative() })
const maxWeekRecords = 1000

type RecordCommit = { commit: string; tree: string; record: unknown }
// an inspection record to write and the commit whose tree its record reuses
type RecordWrite = { inspectionRecord: InspectionRecord; baseCommit: string }
type RecordKey = Pick<InspectionRecord, "dependency" | "to">

const spendPrefix = "health-code/spend"

/**
 * Names the Git reference that holds the inspection record of one dependency and version, by its digest.
 */
export function toRecordReference({ dependency, to }: RecordKey): string {
	const digest = createHash("sha256").update(`${dependency}@${to}`).digest("hex")
	return `health-code/inspections/${digest}`
}

/**
 * Reads the inspection record of a dependency and version, or nothing when it was never inspected.
 */
export async function readInspectionRecord(
	client: GithubClient,
	key: RecordKey,
): Promise<InspectionRecord | undefined> {
	const recordCommit = await readRecordCommit(client, toRecordReference(key))
	const parsed = inspectionRecordSchema.safeParse(recordCommit?.record)

	// treat a reference with an unreadable record as an inspection record without a result
	if (recordCommit && !parsed.success) {
		return { ...key, pullRequest: 0, startedAt: "" }
	}
	return parsed.data
}

/**
 * Claims a dependency and version for one inspection, or reports that another run holds the inspection record.
 */
export async function claimInspectionRecord(client: GithubClient, recordWrite: RecordWrite): Promise<boolean> {
	return (await createInspectionRecord(client, recordWrite)).isCreated
}

/**
 * Writes an inspection record, replacing the one from an earlier inspection of the same dependency and version.
 */
export async function writeInspectionRecord(client: GithubClient, recordWrite: RecordWrite): Promise<void> {
	const { commit, isCreated } = await createInspectionRecord(client, recordWrite)
	if (isCreated) {
		return
	}

	// point the existing reference at the new record
	const reference = toRecordReference(recordWrite.inspectionRecord)
	const updateResponse = await client.send("PATCH", `/git/refs/${reference}`, { sha: commit, force: true })
	if (updateResponse.status !== 200) {
		throw toStateError(updateResponse.status)
	}
}

// store the record in a commit and create the inspection record's reference, which github rejects when it exists
async function createInspectionRecord(
	client: GithubClient,
	{ inspectionRecord, baseCommit }: RecordWrite,
): Promise<{ commit: string; isCreated: boolean }> {
	const tree = await readTree(client, baseCommit)
	const commit = await createRecordCommit(client, { record: inspectionRecord, tree, parents: [] })

	// create the reference once. 422 means it exists
	const reference = `refs/${toRecordReference(inspectionRecord)}`
	const createResponse = await client.send("POST", "/git/refs", { ref: reference, sha: commit })
	if (createResponse.status === 201) {
		return { commit, isCreated: true }
	}

	// github also answers 422 to a request it cannot validate, so confirm that the reference exists
	const existing =
		createResponse.status === 422 ? await client.get(`/git/ref/${toRecordReference(inspectionRecord)}`) : undefined
	if (existing?.status !== 200) {
		throw toStateError(createResponse.status)
	}
	return { commit, isCreated: false }
}

/**
 * Adds up the recorded cost of every inspection in the ISO week that holds the given time.
 */
export async function readWeekSpend(client: GithubClient, now: number): Promise<number> {
	// github answers every matching reference at once, so a week past the bound fails closed
	const weekReferences = await client.get(`/git/matching-refs/${spendPrefix}/${toIsoWeek(now)}/`)
	if (weekReferences.status !== 200 || !Array.isArray(weekReferences.body)) {
		throw toStateError(weekReferences.status)
	}
	if (weekReferences.body.length > maxWeekRecords) {
		throw new UserError(
			`The week holds more than ${maxWeekRecords} spend records. The workflow stops instead of counting part of them.`,
		)
	}

	// read each record's commit and add its cost
	let totalUsd = 0
	for (const reference of weekReferences.body) {
		const commit = readProperty(reference, "object", "sha")
		const response = await client.get(`/git/commits/${commit}`)
		const record = spendRecordSchema.safeParse(parseJson(String(readProperty(response.body, "message") ?? "")))

		// stop the count at a record that cannot be read
		if (response.status !== 200 || !record.success) {
			throw toStateError(response.status)
		}
		totalUsd += record.data.usd
	}
	return Math.round(totalUsd * 1e6) / 1e6
}

/**
 * Records one inspection's cost under its week, in a reference of its own that no other run writes.
 */
export async function addWeekSpend(
	client: GithubClient,
	{ usd, baseCommit, now }: { usd: number; baseCommit: string; now: number },
): Promise<void> {
	const tree = await readTree(client, baseCommit)
	const record = { usd: Math.round(usd * 1e6) / 1e6, id: randomUUID() }
	const commit = await createRecordCommit(client, { record, tree, parents: [] })

	// name the reference after the record's own commit
	const reference = `refs/${spendPrefix}/${toIsoWeek(now)}/${commit}`
	const created = await client.send("POST", "/git/refs", { ref: reference, sha: commit })
	if (created.status !== 201) {
		throw toStateError(created.status)
	}
}

/**
 * Names the ISO week of a time in UTC, such as 2026-W48.
 */
export function toIsoWeek(time: number): string {
	// move to the thursday of the same iso week. the thursday decides the week's year
	const date = new Date(time)
	const day = date.getUTCDay() || 7
	date.setUTCDate(date.getUTCDate() + 4 - day)
	date.setUTCHours(0, 0, 0, 0)
	const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1)
	const week = Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7)
	return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`
}

// read the commit a reference points at and the JSON record in its message
async function readRecordCommit(client: GithubClient, reference: string): Promise<RecordCommit | undefined> {
	const found = await client.get(`/git/ref/${reference}`)
	if (found.status === 404) {
		return undefined
	}

	// require the commit the reference points at
	const commit = readProperty(found.body, "object", "sha")
	if (found.status !== 200 || typeof commit !== "string") {
		throw toStateError(found.status)
	}

	// read the record and the tree the next record can reuse
	const answer = await client.get(`/git/commits/${commit}`)
	const tree = readProperty(answer.body, "tree", "sha")
	const message = readProperty(answer.body, "message")
	if (answer.status !== 200 || typeof tree !== "string" || typeof message !== "string") {
		throw toStateError(answer.status)
	}
	return { commit, tree, record: parseJson(message) }
}

async function readTree(client: GithubClient, commit: string): Promise<string> {
	const answer = await client.get(`/git/commits/${commit}`)
	const tree = readProperty(answer.body, "tree", "sha")
	if (answer.status !== 200 || typeof tree !== "string") {
		throw toStateError(answer.status)
	}
	return tree
}

// store a record as the message of a commit that changes no file
async function createRecordCommit(
	client: GithubClient,
	{ record, tree, parents }: { record: unknown; tree: string; parents: string[] },
): Promise<string> {
	const created = await client.send("POST", "/git/commits", { message: JSON.stringify(record), tree, parents })
	const commit = readProperty(created.body, "sha")
	if (created.status !== 201 || typeof commit !== "string") {
		throw toStateError(created.status)
	}
	return commit
}

function toStateError(status: number): UserError {
	return new UserError(
		`GitHub answered ${status} while reading or writing a reference under refs/health-code/. Check that the job has contents: write and run it again.`,
	)
}
