import assert from "node:assert/strict"
import { test } from "node:test"
import { baseCommit, createFakeRepositoryApi, fakeRepository } from "../fixtures/fakeRepositoryApi.ts"
import { now } from "../fixtures/runPullRequestSteps.ts"
import { createGithubClient, type GithubClient } from "./githubClient.ts"
import {
	addWeekSpend,
	claimInspectionRecord,
	readInspectionRecord,
	readWeekSpend,
	toIsoWeek,
	toRecordReference,
	writeInspectionRecord,
} from "./inspectionRecords.ts"

const inspectionRecord = { dependency: "@scope/widget", to: "2.0.0", pullRequest: 7, startedAt: "2026-11-27T10:00:00Z" }

function setup(): { client: GithubClient; api: ReturnType<typeof createFakeRepositoryApi> } {
	const api = createFakeRepositoryApi({})
	return { api, client: createGithubClient({ repository: fakeRepository, request: api.request }) }
}

test("an inspection record is claimed once, finished and replaced", async () => {
	const { client, api } = setup()
	assert.equal(await readInspectionRecord(client, inspectionRecord), undefined)
	assert.equal(await claimInspectionRecord(client, { inspectionRecord, baseCommit }), true)
	assert.equal(
		await claimInspectionRecord(client, { inspectionRecord: { ...inspectionRecord, pullRequest: 8 }, baseCommit }),
		false,
	)
	assert.deepEqual(await readInspectionRecord(client, inspectionRecord), inspectionRecord)

	// the reference holds a digest and no part of the package name
	const [reference] = [...api.references.keys()]
	assert.match(reference ?? "", /^health-code\/inspections\/[0-9a-f]{64}$/)
	assert.equal(reference, toRecordReference(inspectionRecord))

	// a finished inspection and a later one both replace the record
	const finished = { ...inspectionRecord, status: { state: "failure" as const, description: "Can't fix" } }
	await writeInspectionRecord(client, { inspectionRecord: finished, baseCommit })
	assert.deepEqual(await readInspectionRecord(client, inspectionRecord), finished)
	await writeInspectionRecord(client, { inspectionRecord: { ...inspectionRecord, pullRequest: 9 }, baseCommit })
	assert.equal((await readInspectionRecord(client, inspectionRecord))?.pullRequest, 9)
})

test("another version of the same dependency has no inspection record", async () => {
	const { client } = setup()
	await claimInspectionRecord(client, { inspectionRecord, baseCommit })
	assert.equal(await readInspectionRecord(client, { ...inspectionRecord, to: "2.0.1" }), undefined)
})

test("the week's spend adds up and starts from zero in a new week", async () => {
	const { client } = setup()
	assert.equal(await readWeekSpend(client, now), 0)
	await addWeekSpend(client, { usd: 1.25, baseCommit, now })
	await addWeekSpend(client, { usd: 2.5, baseCommit, now })
	assert.equal(await readWeekSpend(client, now), 3.75)

	// the next monday starts a new total
	const nextMonday = Date.parse("2026-11-30T00:00:00Z")
	assert.equal(await readWeekSpend(client, nextMonday), 0)
	await addWeekSpend(client, { usd: 4, baseCommit, now: nextMonday })
	assert.equal(await readWeekSpend(client, nextMonday), 4)
})

test("costs that two runs record at once both count", async () => {
	const { client, api } = setup()
	await Promise.all([1, 2, 3].map((usd) => addWeekSpend(client, { usd, baseCommit, now })))
	assert.equal(await readWeekSpend(client, now), 6)

	// each record has a reference of its own under the week
	const references = [...api.references.keys()]
	assert.equal(references.length, 3)
	assert.ok(references.every((reference) => /^health-code\/spend\/2026-W48\/[0-9a-f]{40}$/.test(reference)))
})

test("a time names its ISO week in UTC", () => {
	assert.equal(toIsoWeek(now), "2026-W48")
	assert.equal(toIsoWeek(Date.parse("2026-11-29T23:59:59Z")), "2026-W48")
	assert.equal(toIsoWeek(Date.parse("2026-11-30T00:00:00Z")), "2026-W49")
	assert.equal(toIsoWeek(Date.parse("2027-01-01T00:00:00Z")), "2026-W53")
})

test("the week counts all 101 records and fails closed past 1,000", async () => {
	const { client, api } = setup()
	for (let index = 0; index < 101; index++) {
		await addWeekSpend(client, { usd: 1, baseCommit, now })
	}
	assert.equal(await readWeekSpend(client, now), 101)

	// a week whose listing passes the bound counts nothing
	const week = [...api.references.keys()][0]?.replace(/[^/]+$/, "") ?? ""
	for (let index = 0; index < 900; index++) {
		api.references.set(`${week}extra-${index}`, "0".repeat(40))
	}
	await assert.rejects(readWeekSpend(client, now), /more than 1000 spend records/)
})
