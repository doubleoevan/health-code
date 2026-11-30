import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { libraryVersion } from "health-code"
import { replayRepositoryUrl as repository } from "../report.ts"
import { LaunchService } from "./admitInspections.ts"
import { isReplayEnabled } from "./createLiveSource.ts"
import { createSite } from "./createSite.tsx"
import { Inspections } from "./executeInspection.ts"
import { origin, replay, createTestSite as site, waitFor } from "./fixtures/createTestSite.ts"
import { publishReport } from "./publishReport.ts"
import { createReplaySource } from "./replayInspection.ts"
import { InspectionStore } from "./storeInspections.ts"

test("only repository roots receive an ID and Location before execution", async () => {
	const store = new InspectionStore(":memory:")
	const app = site(store)
	const submit = (repositoryUrl?: string): Response | Promise<Response> =>
		app.request("/api/inspections", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ repositoryUrl }),
		})

	// reject urls that do not identify a repository root
	for (const input of [
		undefined,
		"https://code.example/a/b",
		"https://name@github.com/a/b",
		"https://github.com:443/a/b",
		repository + "?ref=main",
		repository + "/tree/main",
		repository + "/%2e",
		repository + "#main",
	]) {
		expect((await submit(input)).status).toBe(400)
	}
	expect(store.claim()).toBeNull()

	// confirm the accepted url resolves to a durable queued inspection
	const response = await submit(repository + ".git/")
	expect(response.status).toBe(202)
	const { id } = await response.json()
	expect(id).toMatch(/^[\w-]{16}$/)

	// match the public location to the normalized stored repository
	expect(response.headers.get("Location")).toBe("/r/" + id)
	expect(store.row(id)?.repositoryUrl).toBe(repository)
	expect(store.row(id)?.state).toBe("queued")
	store.database.close()
})

test("replay honors every timestamp delta and production refuses fixtures", async () => {
	const waits: number[] = []
	const events: number[] = []
	const output = await createReplaySource(async (milliseconds) => {
		waits.push(milliseconds)
	}).inspect(repository, (event) => events.push(event.sequence))

	// compare replay delays and event order with the recorded timestamps
	expect(events).toEqual(output.report.timeline.map((event) => event.sequence))
	const times = output.report.timeline.map((event) => Date.parse(event.timestamp))
	expect(waits).toEqual(times.map((time, index) => time - (times[index - 1] ?? time)))
	expect(Math.max(...waits)).toBeGreaterThan(0)
	expect(() => isReplayEnabled({ NODE_ENV: "production", HEALTH_CODE_REPLAY: "1" })).toThrow()
})

test("startup marks interruptions before the sweep, retries failures and resumes queued work", async () => {
	const directory = mkdtempSync(join(tmpdir(), "site-recovery-"))
	try {
		// leave one inspection running and another queued before restarting
		const path = join(directory, "site.sqlite")
		const original = new InspectionStore(path)
		const interrupted = original.enqueue(repository)
		original.claim()
		const queued = original.enqueue(repository)
		original.database.close()

		// reopen the queue and fail the first sweep attempt
		const store = new InspectionStore(path)
		let attempts = 0
		const source = {
			...replay,
			recover: async () => {
				expect(store.row(interrupted)?.message).toContain("server restarted")
				expect(store.row(queued)?.state).toBe("queued")
				if (++attempts === 1) {
					throw new Error("temporary")
				}
				return 0
			},
		}

		// verify recovery retries before the queue resumes
		const inspections = new Inspections(store, source)
		await inspections.start(async () => {})
		await waitFor(() => store.row(queued)?.state === "complete")
		expect(attempts).toBe(2)
		const id = store.snapshot(queued)?.card?.upgrades[0]?.patches[0]?.digest
		if (!id) {
			throw new Error("missing patch")
		}

		// back up the database after the queued patch is published
		const backup = join(directory, "backup.sqlite")
		store.database.query("VACUUM INTO ?").run(backup)
		store.database.close()
		const restored = new InspectionStore(backup)
		expect((await site(restored).request("/r/" + queued)).status).toBe(200)

		// verify restored patch bytes and interruption state
		const bytes = await (await site(restored).request("/patches/" + id + ".patch")).arrayBuffer()
		expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(id)
		expect(restored.snapshot(interrupted)?.state).toBe("interrupted")
		restored.database.close()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("queue honors the worker bound and retries a short ID collision", async () => {
	// force an id collision and hold both workers in verification
	const ids = ["first", "first", "second", "third"]
	const store = new InspectionStore(":memory:", () => ids.shift() ?? "unexpected")
	const gate = Promise.withResolvers<void>()
	let started = 0
	const inspections = new Inspections(
		store,
		{
			...replay,
			verify: async () => {
				started++
				await gate.promise
			},
		},
		2,
	)

	// check that the third accepted inspection waits for a free slot
	await inspections.start()
	const accepted = Array.from({ length: 3 }, () => inspections.submit(repository))
	await waitFor(() => started === 2)
	expect(accepted).toEqual(["first", "second", "third"])
	expect(store.row("third")?.state).toBe("queued")

	// release both workers and wait for the remaining inspection
	gate.resolve()
	await waitFor(() => store.row("third")?.state === "complete")
	store.database.close()
})

test("reconnect honors the native cursor, streams appended rows and waits for publication", async () => {
	const store = new InspectionStore(":memory:")
	const inspections = new Inspections(store, replay)
	const app = createSite({ inspections, origin, replay: true, assets: { script: "/app.js", styles: [] } })

	// seed only the first events before opening the stream
	const id = store.enqueue(repository)
	const output = await replay.inspect(repository, () => {})
	const events = output.report.timeline
	for (const event of events.slice(0, 4)) {
		store.append(id, event)
	}
	const path = `/api/inspections/${id}/events?after=0`

	// reconnect with the native cursor ahead of the query cursor
	const open = async (after: string): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
		const response = await app.request(path, { headers: { "Last-Event-ID": after } })
		if (!response.body) {
			throw new Error("Missing event stream")
		}
		return response.body.getReader()
	}

	// decode a stream frame and fail if the connection ends early
	const read = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
		const { done, value } = await reader.read()
		if (done) {
			throw new Error("Inspection stream ended before the expected event")
		}
		return new TextDecoder().decode(value)
	}

	// cancel the first connection and check for leftover listeners
	const first = await open("0")
	expect(await read(first)).toContain("id: 4")
	await first.cancel()
	expect(inspections.changes.listenerCount(id)).toBe(0)
	for (const event of events.slice(4, 6)) {
		store.append(id, event)
	}

	// request only events following the last delivered id
	const reader = await open("4")
	const backlog = await read(reader)
	expect(backlog).toContain("id: 5")
	expect(backlog).not.toContain("id: 4")
	expect(await read(reader)).toContain("heartbeat")

	// append the remaining events and wake the live subscriber
	for (const event of events.slice(6)) {
		store.append(id, event)
	}
	inspections.changes.emit(id)
	let resumed = await read(reader)
	while (!resumed.includes("inspection.finished")) {
		resumed += await read(reader)
	}

	// check that finishing the timeline alone leaves the stream open
	expect(resumed).toContain("inspection.finished")
	expect(await read(reader)).toContain("heartbeat")
	store.finish(id, publishReport(output, "MIT"))
	inspections.changes.emit(id)
	expect(await read(reader)).toContain("event: terminal")

	// reconnect after publication and verify terminal state
	const terminal = await open(String(events.length))
	expect(await read(terminal)).toContain("data: complete")
	store.database.close()
})

test("liveness reports the installed library version", async () => {
	const store = new InspectionStore(":memory:")
	const response = await site(store).request("/health/live")
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ live: true, version: libraryVersion })
	store.database.close()
})

test("an unexpected route error logs its route and type in one JSON line without the repository URL", async () => {
	const store = new InspectionStore(":memory:")
	const app = site(store)
	store.snapshot = () => {
		throw new TypeError("Could not read https://github.com/example/private-repository")
	}

	// collect the error log while the report route fails
	const lines: string[] = []
	const original = console.error
	console.error = (line: unknown) => void lines.push(String(line))

	// request the failing report with a request ID
	try {
		const response = await app.request("/r/abc", { headers: { "x-request-id": "request-1" } })
		expect(response.status).toBe(500)
		expect(await response.text()).not.toContain("github.com")
	} finally {
		console.error = original
	}

	// name the route pattern and the error type and leave out the message
	expect(lines).toHaveLength(1)
	expect(JSON.parse(lines[0] ?? "")).toEqual({
		event: "request-error",
		method: "GET",
		route: "/r/:id",
		error: "TypeError",
		code: null,
		requestId: "request-1",
	})
	expect(lines[0]).not.toContain("github.com")
})

test("the hosted site sends its security policy on a report page and a local site sends none", async () => {
	const store = new InspectionStore(":memory:")
	const id = store.enqueue(repository)
	const assets = { script: "/assets/client.js", styles: [] }
	const hosted = createSite({
		inspections: new Inspections(store, replay, 2, new LaunchService({}, false)),
		origin,
		replay: false,
		assets,
	})

	// allow the site's own resources and Turnstile, forbid framing and keep HTTPS for a year
	const response = await hosted.request(`/r/${id}`)
	expect(response.status).toBe(200)
	const policy = response.headers.get("content-security-policy") ?? ""
	for (const directive of [
		"default-src 'self'",
		"script-src 'self' https://challenges.cloudflare.com",
		"frame-src https://challenges.cloudflare.com",
		"connect-src 'self'",
		"style-src 'self'",
		"frame-ancestors 'none'",
	]) {
		expect(policy).toContain(directive)
	}
	expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000")
	expect(response.headers.get("x-frame-options")).toBe("DENY")

	// send no policy from a local site, so the development server keeps hot reload
	const local = createSite({ inspections: new Inspections(store, replay), origin, replay: false, assets })
	expect((await local.request(`/r/${id}`)).headers.has("content-security-policy")).toBe(false)
	store.database.close()
})
