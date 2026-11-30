import assert from "node:assert/strict"
import { test } from "node:test"
import { createGithubClient } from "./githubClient.ts"

// answer every page with one item, and with a Link header the test chooses
function createPagedApi(toLink: (page: number) => string | undefined): { request: typeof fetch; urls: string[] } {
	const urls: string[] = []
	const request = (async (input: Parameters<typeof fetch>[0]) => {
		// record each address and answer its page number
		urls.push(String(input))
		const page = Number(new URL(String(input)).searchParams.get("page"))
		const link = toLink(page)
		return Response.json([page], link ? { headers: { link } } : undefined)
	}) as typeof fetch
	return { request, urls }
}

test("a listing reads every page on its own path and never follows a header's address", async () => {
	const api = createPagedApi((page) => (page < 2 ? '<https://elsewhere.example/steal?page=2>; rel="next"' : undefined))
	const client = createGithubClient({ repository: "example/project", token: "workflow-token", request: api.request })
	assert.deepEqual(await client.getAll("/issues/7/comments?per_page=100"), { status: 200, items: [1, 2] })
	assert.deepEqual(api.urls, [
		"https://api.github.com/repos/example/project/issues/7/comments?per_page=100&page=1",
		"https://api.github.com/repos/example/project/issues/7/comments?per_page=100&page=2",
	])
})

test("a listing past ten pages fails closed", async () => {
	const api = createPagedApi(() => '<https://api.github.com/next>; rel="next"')
	const client = createGithubClient({ repository: "example/project", request: api.request })
	await assert.rejects(client.getAll("/commits/abc/check-runs?per_page=100"), /more than 10 pages/)
	assert.equal(api.urls.length, 10)
})

test("a used-up request limit names the UTC time it lifts", async () => {
	const reset = Date.UTC(2026, 10, 29, 14, 32) / 1000
	const client = createGithubClient({
		repository: "example/project",
		request: (async () =>
			new Response(null, {
				status: 403,
				headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
			})) as unknown as typeof fetch,
	})
	await assert.rejects(client.get("/pulls"), {
		message: "GitHub's request limit for the workflow's token is used up until 14:32 UTC. Run the job again then.",
	})
})

test("a page past the byte bound fails with the bound and the path, not an empty body", async () => {
	const page = JSON.stringify([{ body: "x".repeat(5 * 1024 * 1024) }])
	const client = createGithubClient({
		repository: "example/project",
		request: (async () => new Response(page)) as unknown as typeof fetch,
	})
	await assert.rejects(client.get("/commits/abc/check-runs?per_page=100"), {
		message:
			"GitHub sent more than 4 MiB at /commits/abc/check-runs. The workflow stops instead of reading part of the answer.",
	})
})

test("a passed wait names itself and the path", async () => {
	// check that headers that never arrive name the header wait
	const stall = ((_input: unknown, init?: RequestInit) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
		})) as unknown as typeof fetch
	const client = createGithubClient({ repository: "example/project", request: stall, headerTimeoutMs: 1000 })
	await assert.rejects(client.get("/pulls?state=open"), {
		message: "GitHub sent no answer within 1 second at /pulls. Run the job again in a minute.",
	})

	// send the headers at once and a body that ends only on abort, as fetch does
	const streamUntilAbort = (async (_input: unknown, init?: RequestInit) => {
		const body = new ReadableStream({
			start: (controller) => init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason)),
		})
		return new Response(body)
	}) as unknown as typeof fetch

	// check that an answer past the read limit names the read limit
	const slowClient = createGithubClient({
		repository: "example/project",
		request: streamUntilAbort,
		answerTimeoutMs: 30,
	})
	await assert.rejects(
		slowClient.get("/pulls"),
		/GitHub took longer than .+ to send its answer at \/pulls\. Run the job/,
	)
})
