import { Database } from "bun:sqlite"
import { dirname, join } from "node:path"
import { readBoundedBytes } from "health-code"

const mebibyte = 1024 * 1024

// the largest body the cache keeps, the largest GitHub record the site reads and the bytes the cache holds in all
const maxCachedBytes = 256 * 1024
export const maxRecordBytes = mebibyte
const defaultMaxTotalBytes = 256 * mebibyte

// the writes between prunes, and how old a use must be before a hit records a new one
const writesPerPrune = 100
const useRefreshMs = 10 * 60 * 1000

// the tree and blob reads GitHub addresses by SHA, which never change
const objectPathPattern = /^\/repos\/[^/]+\/[^/]+\/git\/(?:trees|blobs)\/[a-f0-9]{40}(?:\?recursive=1)?$/

// the repository record and commit reads the upgrade menu sends, which change and carry an ETag
const conditionalPathPattern = /^\/repos\/[^/]+\/[^/]+(?:\/commits\/[^/?]+)?$/

type CachedRead = { etag: string | null; body: Uint8Array<ArrayBuffer> }

/**
 * Opens the GitHub read cache in its own database beside the Inspection database.
 */
export function openGithubReadCache(inspectionDatabasePath: string): GithubReadCache {
	const path =
		inspectionDatabasePath === ":memory:" ? ":memory:" : join(dirname(inspectionDatabasePath), "github-reads.sqlite")
	return new GithubReadCache(new Database(path, { create: true }))
}

/**
 * Keeps GitHub reads in SQLite: repository records, branch heads and commits with their ETag for a conditional
 * request, and trees and blobs outright. It keeps the most recently used bodies up to a total size.
 */
export class GithubReadCache {
	private writeCount = 0
	constructor(
		readonly database: Database,
		private readonly maxTotalBytes = defaultMaxTotalBytes,
	) {
		// let the upgrade menu process read while this one writes, and wait for its writes
		database.exec("PRAGMA journal_mode=WAL")
		database.exec("PRAGMA busy_timeout=5000")

		// keep each body apart from its size and last use, so pruning and marking a use never touch a body
		database.exec(`CREATE TABLE IF NOT EXISTS github_read_bodies(url TEXT PRIMARY KEY, etag TEXT, body BLOB NOT NULL);
			CREATE TABLE IF NOT EXISTS github_read_uses(url TEXT PRIMARY KEY, size INTEGER NOT NULL, used INTEGER NOT NULL);
			CREATE INDEX IF NOT EXISTS github_read_recent_uses ON github_read_uses(used)`)
	}

	// read a body and mark it used once its last use is old
	read(cacheKey: string): CachedRead | null {
		const row = this.database
			.query<CachedRead, [string]>("SELECT etag, body FROM github_read_bodies WHERE url=?")
			.get(cacheKey)

		// record the use of a hit at most once per refresh window
		if (row) {
			const now = Date.now()
			this.database
				.query("UPDATE github_read_uses SET used=? WHERE url=? AND used<?")
				.run(now, cacheKey, now - useRefreshMs)
		}
		return row
	}

	// keep a small body, and prune every hundred writes
	write(cacheKey: string, etag: string | null, body: Uint8Array<ArrayBuffer>): void {
		if (body.byteLength > maxCachedBytes) {
			return
		}

		// store the body with its size and the time of its use
		this.database.transaction(() => {
			this.database.query("INSERT OR REPLACE INTO github_read_bodies VALUES(?,?,?)").run(cacheKey, etag, body)
			this.database
				.query("INSERT OR REPLACE INTO github_read_uses VALUES(?,?,?)")
				.run(cacheKey, body.byteLength, Date.now())
		})()

		// prune the cache every hundred writes
		if (++this.writeCount % writesPerPrune === 0) {
			this.prune()
		}
	}

	/**
	 * Drops the least recently used bodies past the total size.
	 */
	prune(): void {
		const totalBytes =
			this.database.query<{ total: number }, []>("SELECT coalesce(sum(size),0) total FROM github_read_uses").get()
				?.total ?? 0
		if (totalBytes <= this.maxTotalBytes) {
			return
		}

		// keep the newest uses whose sizes fit, and delete the rest with their bodies
		const overflow = `SELECT url FROM (SELECT url, sum(size) OVER (ORDER BY used DESC, url) running FROM github_read_uses)
			WHERE running>?`
		this.database.transaction(() => {
			this.database.query(`DELETE FROM github_read_bodies WHERE url IN (${overflow})`).run(this.maxTotalBytes)
			this.database.query(`DELETE FROM github_read_uses WHERE url IN (${overflow})`).run(this.maxTotalBytes)
		})()
	}
}

/**
 * Sends a GitHub read with the cached ETag, answers an unchanged resource from the cache and caches a new answer.
 * GitHub does not count an unchanged answer against the token's rate limit.
 */
export async function requestWithEtag({
	cache,
	request,
	url,
	init,
}: {
	cache: GithubReadCache | undefined
	request: typeof fetch
	url: string
	init: RequestInit & { headers: Record<string, string> }
}): Promise<Response> {
	// key the answer by its address and the representation it was read in
	const accept = new Headers(init.headers).get("accept") ?? ""
	const key = `${url} ${accept}`
	const cachedRead = cache?.read(key)
	const headers = cachedRead?.etag ? { ...init.headers, "If-None-Match": cachedRead.etag } : init.headers
	const response = await request(url, { ...init, headers })

	// answer an unchanged resource from the cache
	if (response.status === 304 && cachedRead) {
		return new Response(cachedRead.body, { status: 200, headers: response.headers })
	}

	// cache a new answer that carries an ETag
	const etag = response.headers.get("etag")
	if (!cache || response.status !== 200 || !etag || !response.body) {
		return response
	}

	// read the new answer within the record bound, and keep it with its ETag
	const body = await readBoundedBytes(response.body, maxRecordBytes)
	if (!body) {
		throw new Error("GitHub sent a record past its size limit")
	}
	cache.write(key, etag, body)
	return new Response(body, { status: 200, headers: response.headers })
}

/**
 * Wraps a request so tree and blob reads come from the cache when present and fill it when small enough, and
 * repository record and commit reads send the cached ETag.
 */
export function toObjectCachingRequest(cache: GithubReadCache, request: typeof fetch = fetch): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : input)
		const isGithubApi = url.origin === "https://api.github.com"
		const path = url.pathname + url.search

		// send a conditional request for a repository record or a commit
		if (isGithubApi && conditionalPathPattern.test(path)) {
			const headers = Object.fromEntries(new Headers(init?.headers))
			return requestWithEtag({ cache, request, url: url.href, init: { ...init, headers } })
		}
		if (!isGithubApi || !objectPathPattern.test(path)) {
			return request(input, init)
		}

		// key the body by its address and the representation it was read in
		const accept = new Headers(init?.headers).get("accept") ?? ""
		const key = `${url.href} ${accept}`
		const cachedRead = cache.read(key)
		if (cachedRead) {
			return new Response(cachedRead.body, { status: 200 })
		}

		// read the object from GitHub on a miss
		const response = await request(input, init)
		if (response.status !== 200 || !response.body) {
			return response
		}

		// pass the body on while keeping a copy that stays under the cache's size. a failed write only skips the cache
		const [body, copy] = response.body.tee()
		void readSmallBody(copy)
			.then((bytes) => bytes && cache.write(key, null, bytes))
			.catch(() => undefined)
		return new Response(body, { status: 200, headers: response.headers })
	}) as typeof fetch
}

// read a body up to the cache's size, and give up on a larger one or one that fails to arrive
async function readSmallBody(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer> | undefined> {
	return readBoundedBytes(stream, maxCachedBytes).catch(() => undefined)
}
