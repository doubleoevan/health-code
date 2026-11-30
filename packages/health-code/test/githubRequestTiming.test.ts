import assert from "node:assert/strict"
import { test } from "node:test"
import { InspectionError } from "../src/contracts.ts"
import { type GithubSession, requestGithubApi } from "../src/upgrades/requestGithubApi.ts"
import { RequestTimeoutError, requestWithHeaderTimeout } from "../src/upgrades/requestWithHeaderTimeout.ts"

// the fake timers bun's test runner provides, which also drive AbortSignal.timeout
declare const jest: { useFakeTimers(): void; useRealTimers(): void; advanceTimersByTime(milliseconds: number): void }

const path = "/repos/example/project"
const accept = "application/vnd.github+json"

// build a session whose requests the test answers, and let pending promises settle
function toSession(request: (signal: AbortSignal) => Promise<Response>): GithubSession {
	const fetcher = (_url: string | URL | Request, init?: RequestInit): Promise<Response> =>
		request(init?.signal ?? new AbortController().signal)
	return {
		repository: "example/project",
		request: fetcher as typeof fetch,
		signal: new AbortController().signal,
		requestCount: 0,
	}
}
async function settle(): Promise<void> {
	for (let turn = 0; turn < 20; turn++) {
		await Promise.resolve()
	}
}

test("a body that streams for 15 seconds after the headers still reads", async () => {
	jest.useFakeTimers()
	try {
		// send the headers at once and finish the body 15 seconds later, ending it when the request is aborted
		const session = toSession(async (signal) => {
			const body = new ReadableStream<Uint8Array>({
				start: (controller) => {
					controller.enqueue(new TextEncoder().encode('{"full_name":'))
					const timer = setTimeout(() => {
						controller.enqueue(new TextEncoder().encode('"example/project"}'))
						controller.close()
					}, 15_000)

					// end the body on abort, as fetch does
					signal.addEventListener("abort", () => {
						clearTimeout(timer)
						controller.error(signal.reason)
					})
				},
			})
			return new Response(body, { status: 200 })
		})

		// read the whole body once the 15 seconds pass
		const reading = requestGithubApi(session, { path, accept }).then((response) => response.json())
		await settle()
		jest.advanceTimersByTime(15_000)
		assert.deepEqual(await reading, { full_name: "example/project" })
	} finally {
		jest.useRealTimers()
	}
})

test("headers that take 31 seconds fail the request", async () => {
	jest.useFakeTimers()
	try {
		// answer 31 seconds later unless the request is aborted first
		const session = toSession(
			(signal) =>
				new Promise((resolve, reject) => {
					const timer = setTimeout(() => resolve(new Response("{}", { status: 200 })), 31_000)
					signal.addEventListener("abort", () => {
						clearTimeout(timer)
						reject(signal.reason)
					})
				}),
		)

		// pass the 30 second header timeout
		const reading = requestGithubApi(session, { path, accept }).then(
			() => assert.fail("expected the headers to time out"),
			(error: unknown) => error,
		)
		await settle()
		jest.advanceTimersByTime(31_000)

		// fail as an unavailable api that names the wait
		const error = await reading
		assert.ok(error instanceof InspectionError, String(error))
		assert.equal(error.code, "github-unavailable")
		assert.equal(error.message, "GitHub sent no response within 30 seconds. Try again in a minute.")
	} finally {
		jest.useRealTimers()
	}
})

test("a request names the wait that ran out and keeps the caller's cancellation and other failures", async () => {
	// fail a request only with the reason its signal ends on
	const stall = ((_url: string, init?: RequestInit) =>
		new Promise((_resolve, reject) => {
			init?.signal?.throwIfAborted()
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
		})) as unknown as typeof fetch
	const readFailure = (promise: Promise<unknown>): Promise<unknown> =>
		promise.then(
			() => assert.fail("expected the request to fail"),
			(error: unknown) => (error instanceof RequestTimeoutError ? error.kind : error),
		)

	// headers that never arrive name the header timeout
	const url = "https://api.github.com/repos/example/project"
	assert.equal(await readFailure(requestWithHeaderTimeout({ request: stall, url, headerTimeoutMs: 10 })), "headers")

	// send the headers at once and a body that ends only when the request is aborted
	const streamUntilAbort = (async (_url: string, init?: RequestInit) => {
		const body = new ReadableStream({
			start: (controller) => init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason)),
		})
		return new Response(body)
	}) as unknown as typeof fetch

	// an answer that outlasts its own wait after the headers arrive names the answer wait
	const answerOptions = { url, headerTimeoutMs: 1000, answerTimeoutMs: 10 }
	const readText = (response: Response): Promise<string> => response.text()
	const answerFailure = requestWithHeaderTimeout({ ...answerOptions, request: streamUntilAbort, readAnswer: readText })
	assert.equal(await readFailure(answerFailure), "answer")

	// keep a caller's cancellation as it is
	const controller = new AbortController()
	controller.abort(new Error("stopped by the caller"))
	const cancelled = requestWithHeaderTimeout({ request: stall, url, headerTimeoutMs: 10, signal: controller.signal })
	assert.equal(((await readFailure(cancelled)) as Error).message, "stopped by the caller")

	// keep a failed read as it is
	const request = (async () => new Response("{}")) as unknown as typeof fetch
	const readBadly = (): Promise<never> => Promise.reject(new Error("unreadable answer"))
	const failedRead = requestWithHeaderTimeout({ request, url, headerTimeoutMs: 10, readAnswer: readBadly })
	assert.equal(((await readFailure(failedRead)) as Error).message, "unreadable answer")
})
