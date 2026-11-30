import assert from "node:assert/strict"
import { test } from "node:test"
import { RequestTimeoutError } from "health-code"
import {
	createFakeRepositoryApi,
	type FakeRepositoryApi,
	fakeRepository,
	toHeadCommit,
	withWorkflowEvent,
} from "../fixtures/fakeRepositoryApi.ts"
import { UserError } from "../userError.ts"
import { createGithubClient } from "./githubClient.ts"
import { setStatus } from "./pullRequestWrites.ts"
import { waitForInspection } from "./waitForInspection.ts"

type Wait = { outcome: string; lines: string[]; sleepCount: number }
type WaitSetup = {
	event?: { name: string; payload: unknown }
	settings?: Record<string, string>

	// what happens while the step sleeps between two polls
	onSleep?: (sleepCount: number) => Promise<void>
}

const pullRequestEvent = { name: "pull_request", payload: { pull_request: { number: 7 } } }

// run the wait step with a clock that moves only when the step sleeps
async function wait(
	api: FakeRepositoryApi,
	{ event = pullRequestEvent, settings, onSleep }: WaitSetup = {},
): Promise<Wait> {
	const lines: string[] = []
	let time = 0
	let sleepCount = 0

	// advance the clock by each sleep and let the test change the status meanwhile
	const sleep = async (milliseconds: number): Promise<void> => {
		time += milliseconds
		sleepCount++
		await onSleep?.(sleepCount)
	}
	const outcome = await withWorkflowEvent(event, (environment) =>
		waitForInspection({
			environment: { ...environment, ...settings },
			request: api.request,
			sleep,
			now: () => time,
			log: (line) => lines.push(line),
		}),
	)
	return { outcome, lines, sleepCount }
}

// set the inspection's status on the head of pull request 7
async function setHeadStatus(
	api: FakeRepositoryApi,
	state: "pending" | "success" | "failure" | "error",
): Promise<void> {
	const client = createGithubClient({ repository: fakeRepository, request: api.request })
	await setStatus(client, { commit: toHeadCommit(7), status: { state, description: state } })
}

test("the wait ends when the status on a major's head leaves pending", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const result = await wait(api, {
		onSleep: async (sleepCount) => {
			// start the inspection during the first sleep and end it during the third
			if (sleepCount === 1) {
				await setHeadStatus(api, "pending")
			}
			if (sleepCount === 3) {
				await setHeadStatus(api, "failure")
			}
		},
	})
	assert.deepEqual([result.outcome, result.sleepCount], ["inspected", 3])
	assert.match(result.lines[0] ?? "", /waiting for the inspection of widget 2\.0\.0/)
})

test("anything but a pull request with one major upgrade returns at once", async () => {
	const minor = await wait(createFakeRepositoryApi({ 7: { to: "1.3.0" } }))
	const mixed = await wait(createFakeRepositoryApi({ 7: { to: "2.0.0", files: ["package.json", "src/index.ts"] } }))
	const push = await wait(createFakeRepositoryApi({}), { event: { name: "push", payload: {} } })
	assert.deepEqual(
		[minor, mixed, push].map((result) => [result.outcome, result.sleepCount]),
		[
			["skipped", 0],
			["skipped", 0],
			["skipped", 0],
		],
	)
})

test("an inspection that did not run lets the job continue with a warning, or fails it when required", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	await setHeadStatus(api, "error")
	const result = await wait(api)
	assert.equal(result.outcome, "not-inspected")
	assert.match(
		result.lines.at(-1) ?? "",
		/^::warning::Health Code: The health inspector did not try this upgrade\..* The job continues\.$/,
	)
	await assert.rejects(
		wait(api, { settings: { HEALTH_CODE_REQUIRE_INSPECTION: "true" } }),
		(error) => error instanceof UserError && /requires an inspection before it installs/.test(error.message),
	)
})

test("a job for a head the pull request has left gets no result, and fails when one is required", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	await setHeadStatus(api, "success")
	const staleHead = { number: 7, head: { sha: "9".repeat(40) } }
	const event = { name: "pull_request", payload: { pull_request: staleHead } }

	// the newer head's result does not answer for the commit this job tests
	const result = await wait(api, { event })
	assert.deepEqual([result.outcome, result.sleepCount], ["moved", 0])
	await assert.rejects(wait(api, { event, settings: { HEALTH_CODE_REQUIRE_INSPECTION: "true" } }), UserError)
})

test("no status within the time limit ends the wait the same way", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const result = await wait(api, { settings: { HEALTH_CODE_WAIT_MINUTES: "1" } })
	assert.deepEqual([result.outcome, result.sleepCount], ["timed-out", 2])

	// poll 20 times in the first 10 minutes, then every 2 minutes, for the default 270 minutes
	const long = await wait(api)
	assert.deepEqual([long.outcome, long.sleepCount], ["timed-out", 20 + 130])
	assert.match(result.lines.at(-1) ?? "", /No inspection result arrived within the wait step's time limit/)
	await assert.rejects(
		wait(api, { settings: { HEALTH_CODE_WAIT_MINUTES: "1", HEALTH_CODE_REQUIRE_INSPECTION: "true" } }),
		UserError,
	)
})

test("the wait finds the status behind 100 other contexts", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const others = Array.from({ length: 100 }, (_, index) => ({
		context: `ci-${index}`,
		state: "success",
		description: "",
	}))
	api.statuses.set(toHeadCommit(7), [...others, { context: "health-code", state: "failure", description: "" }])
	const result = await wait(api)
	assert.equal(result.outcome, "inspected")
})

test("a head with more statuses than the client reads stops the wait with the client's message", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	const others = Array.from({ length: 1001 }, (_, index) => ({
		context: `ci-${index}`,
		state: "success",
		description: "",
	}))
	api.statuses.set(toHeadCommit(7), others)
	await assert.rejects(wait(api), (error) => error instanceof UserError && /more than 10 pages/.test(error.message))
})

// answer the first status polls with a GitHub status or a thrown error each, then with the fake's statuses
function failStatusPolls(api: FakeRepositoryApi, failures: (number | Error)[]): { count: number } {
	const request = api.request
	const statusPolls = { count: 0 }
	api.request = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		// take the next failure for a status poll, and pass every other request through
		const isStatusPoll = /\/commits\/[0-9a-f]+\/status/.test(String(input))
		const failure = isStatusPoll ? failures[statusPolls.count++] : undefined
		if (failure instanceof Error) {
			throw failure
		}

		// answer a failure as GitHub would, with a JSON body and the status
		return failure ? Response.json({ message: "failed" }, { status: failure }) : request(input, init)
	}) as typeof fetch
	return statusPolls
}

test("a poll whose GitHub answer times out counts as no status, and the wait goes on", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	await setHeadStatus(api, "success")

	// time out the first status poll as a header wait that ran out, then poll again and find the status
	const statusPolls = failStatusPolls(api, [new RequestTimeoutError("headers")])
	const result = await wait(api)
	assert.deepEqual([result.outcome, result.sleepCount, statusPolls.count], ["inspected", 1, 2])
})

test("a dropped poll and a 5xx answer count as no status, and the wait goes on", async () => {
	const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	await setHeadStatus(api, "success")
	const statusPolls = failStatusPolls(api, [new TypeError("fetch failed"), 500, 502, 503])
	const result = await wait(api)
	assert.deepEqual([result.outcome, result.sleepCount, statusPolls.count], ["inspected", 4, 5])

	// keep polling a listing that only fails until the time limit
	const failing = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	failStatusPolls(failing, [503, 503, 503])
	const timedOut = await wait(failing, { settings: { HEALTH_CODE_WAIT_MINUTES: "1" } })
	assert.deepEqual([timedOut.outcome, timedOut.sleepCount], ["timed-out", 2])
})

test("a status listing GitHub answers with 401, 403 or 404 stops the wait and names the status", async () => {
	const messages = {
		401: /^GitHub rejected the workflow's token with 401\./,
		403: /^GitHub rejected the workflow's token with 403\./,
		404: /^GitHub answered the status listing with 404\./,
	}
	for (const [status, message] of Object.entries(messages)) {
		const api = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
		failStatusPolls(api, [Number(status)])
		await assert.rejects(wait(api), (error) => error instanceof UserError && message.test(error.message))
	}
})

test("a status listing GitHub answers with 429 or another 4xx stops the wait", async () => {
	const limited = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	failStatusPolls(limited, [429])
	await assert.rejects(wait(limited), (error) => error instanceof UserError && /request limit/.test(error.message))
	const unprocessable = createFakeRepositoryApi({ 7: { to: "2.0.0" } })
	failStatusPolls(unprocessable, [422])
	await assert.rejects(
		wait(unprocessable),
		(error) => error instanceof UserError && /status listing with 422\./.test(error.message),
	)
})
