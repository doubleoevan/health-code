import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { replayRepositoryUrl as repository } from "../report.ts"
import { GithubReadCache, toObjectCachingRequest } from "./cacheGithubReads.ts"
import { InspectionStore } from "./storeInspections.ts"
import { createRepositoryLookup } from "./verifyRepository.ts"

// answer GitHub's repository record and branch head with an ETag, and an unchanged resource with 304
function toFakeGithub(): { request: typeof fetch; reads: string[] } {
	const reads: string[] = []
	const request = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = String(input)
		const tag = url.includes("/git/ref/heads/") ? '"head"' : '"record"'
		const isConditional = new Headers(init?.headers).get("if-none-match") === tag

		// record the kind of read and answer an unchanged resource with no body
		reads.push(`${isConditional ? "conditional" : "full"} ${new URL(url).pathname}`)
		if (isConditional) {
			return new Response(null, { status: 304, headers: { etag: tag } })
		}

		// send the full answer with its tag
		const body = url.includes("/git/ref/heads/")
			? { object: { sha: "b".repeat(40) } }
			: { id: 1, size: 1, private: false, visibility: "public", default_branch: "main" }
		return Response.json(body, { headers: { etag: tag } })
	}
	return { request: request as typeof fetch, reads }
}

test("two reads of the same head send one full request and one conditional request", async () => {
	const store = new InspectionStore(":memory:")
	const github = toFakeGithub()
	const lookup = createRepositoryLookup({ request: github.request, cache: store.githubReads })

	// resolve the head twice and answer the second from the cache
	const first = await lookup.resolve?.(repository)
	const second = await lookup.resolve?.(repository)
	expect(first?.revision).toBe("b".repeat(40))
	expect(second).toEqual(first)
	const head = new URL(repository).pathname
	expect(github.reads.filter((read) => read.endsWith("/git/ref/heads/main"))).toEqual([
		`full /repos${head}/git/ref/heads/main`,
		`conditional /repos${head}/git/ref/heads/main`,
	])
	store.database.close()
})

test("a blob read twice is requested once, and a tree read under another representation is not shared", async () => {
	// count the requests that reach GitHub past the cache
	const store = new InspectionStore(":memory:")
	let requests = 0
	const request = (async () => {
		requests++
		return new Response("blob text", { status: 200 })
	}) as unknown as typeof fetch
	const cached = toObjectCachingRequest(store.githubReads, request)
	const blob = `https://api.github.com/repos/example/project/git/blobs/${"c".repeat(40)}`

	// read the same blob twice and a different representation once
	expect(await (await cached(blob, { headers: { accept: "application/vnd.github.raw" } })).text()).toBe("blob text")
	await Bun.sleep(0)
	expect(await (await cached(blob, { headers: { accept: "application/vnd.github.raw" } })).text()).toBe("blob text")
	await cached(blob, { headers: { accept: "application/json" } })
	expect(requests).toBe(2)

	// pass other reads through
	await cached("https://api.github.com/repos/example/project/git/ref/heads/main")
	expect(requests).toBe(3)
	await Bun.sleep(0)
	store.database.close()
})

test("a rate-limited repository read names the UTC time the limit lifts", async () => {
	const reset = Date.UTC(2026, 10, 29, 14, 32) / 1000
	const request = (async () =>
		new Response(null, {
			status: 403,
			headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
		})) as unknown as typeof fetch
	await expect(createRepositoryLookup({ request }).resolve?.(repository)).rejects.toThrow(
		"GitHub is limiting requests until 14:32 UTC. Try again then.",
	)
})

test("the menu process sends its repository record and commit reads with the cached ETag", async () => {
	const store = new InspectionStore(":memory:")
	const github = toFakeGithub()
	const cached = toObjectCachingRequest(store.githubReads, github.request)
	const record = "https://api.github.com/repos/example/project"
	const headers = { accept: "application/vnd.github+json", authorization: "Bearer token" }

	// read the record twice and answer the second from the cache
	const first = await (await cached(record, { headers })).json()
	const second = await cached(record, { headers })
	expect(second.status).toBe(200)
	expect(await second.json()).toEqual(first)
	expect(github.reads).toEqual(["full /repos/example/project", "conditional /repos/example/project"])
	store.database.close()
})

test("the GitHub read cache keeps its own database beside the Inspection database", () => {
	const directory = mkdtempSync(join(tmpdir(), "github-reads-"))
	const store = new InspectionStore(join(directory, "inspections.sqlite"))

	// check that the upgrade menu process gets a path that holds only the cache
	expect(store.githubReads.database.filename).toBe(join(directory, "github-reads.sqlite"))

	// check that only the cache's database holds the GitHub read tables
	const tables = (database: Database): string[] =>
		database
			.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'github_read%'")
			.all()
			.map((row) => row.name)
	expect(tables(store.database)).toEqual([])
	expect(tables(store.githubReads.database).sort()).toEqual(["github_read_bodies", "github_read_uses"])

	// close both databases and remove their folder
	store.githubReads.database.close()
	store.database.close()
	rmSync(directory, { recursive: true })
})

test("a cache hit leaves the body alone, and pruning keeps the newest bodies within the byte bound", () => {
	const cache = new GithubReadCache(new Database(":memory:"), 300)
	const body = (): Uint8Array<ArrayBuffer> => new Uint8Array(100)

	// check that reading a fresh body writes nothing
	cache.write("first", null, body())
	const changes = (): number =>
		cache.database.query<{ count: number }, []>("SELECT total_changes() count").get()?.count ?? 0
	const before = changes()
	expect(cache.read("first")?.body.byteLength).toBe(100)
	expect(changes()).toBe(before)

	// write four bodies of 100 bytes a millisecond apart and keep the newest three
	for (const url of ["second", "third", "fourth"]) {
		Bun.sleepSync(2)
		cache.write(url, null, body())
	}

	// check that pruning drops the oldest body and keeps the rest within the bound
	cache.prune()
	expect(cache.read("first")).toBeNull()
	expect(["second", "third", "fourth"].map((url) => cache.read(url)?.body.byteLength)).toEqual([100, 100, 100])

	// check that the kept bodies fill the bound
	const total = cache.database.query<{ total: number }, []>("SELECT sum(size) total FROM github_read_uses").get()
	expect(total?.total).toBe(300)
	cache.database.close()
})

test("a GitHub read is timed to its headers, so a slow body still arrives and missing headers fail", async () => {
	// send the headers at once and the body over three times the header timeout
	const slowBody = (async () => {
		const encoder = new TextEncoder()
		const body = JSON.stringify({ id: 1, size: 1, private: false, visibility: "public", default_branch: "main" })

		// stream the record twenty characters at a time
		const stream = new ReadableStream<Uint8Array>({
			async start(controller): Promise<void> {
				for (const character of body.match(/.{1,20}/g) ?? []) {
					await Bun.sleep(30)
					controller.enqueue(encoder.encode(character))
				}
				controller.close()
			},
		})
		return new Response(stream, { status: 200 })
	}) as unknown as typeof fetch
	const lookup = createRepositoryLookup({ request: slowBody, headerTimeoutMs: 50 })
	await expect(lookup.verify(repository)).resolves.toBeUndefined()

	// never send headers, and end the request at the header timeout
	const silent = ((_input: string, init?: RequestInit) =>
		new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
		})) as unknown as typeof fetch
	const started = Date.now()
	await expect(createRepositoryLookup({ request: silent, headerTimeoutMs: 50 }).verify(repository)).rejects.toThrow(
		"GitHub could not verify this repository right now. Please try again.",
	)
	expect(Date.now() - started).toBeLessThan(1000)
})
