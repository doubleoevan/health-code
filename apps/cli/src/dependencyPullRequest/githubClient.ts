import {
	builtInLimits,
	limitSettings,
	RequestTimeoutError,
	readBoundedBytes,
	readGithubRateLimit,
	requestWithHeaderTimeout,
	toDurationText,
	toGithubHeaders,
	toUtcTime,
} from "health-code"
import { UserError } from "../userError.ts"

const apiOrigin = "https://api.github.com"
const maxResponseBytes = 4 * 1024 * 1024
const maxPages = 10

/**
 * Marks a GitHub answer whose headers or whole answer did not arrive in time.
 */
export class GithubTimeoutError extends UserError {}

// one answer from GitHub's API with its parsed JSON body, and whether its Link header names a next page
type GithubResponse = { status: number; body: unknown; hasNext: boolean }

// every page of a listing, or the status of the first page that failed
type GithubListing = { status: number; items?: unknown[] }

// the first item of a listing that matches, if one is within the bound, or the status of the first page that failed
type GithubMatch = { status: number; item?: unknown }

// the calls a workflow step makes to one repository with the workflow's token
export type GithubClient = {
	repository: string
	get(path: string): Promise<GithubResponse>
	getAll(path: string, readItems?: (body: unknown) => unknown): Promise<GithubListing>
	find(path: string, isMatch: (item: unknown) => boolean): Promise<GithubMatch>
	send(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<GithubResponse>
}

type GithubClientOptions = {
	repository: string
	token?: string
	request?: typeof fetch
	signal?: AbortSignal

	// the wait for an answer's headers and for the whole answer
	headerTimeoutMs?: number
	answerTimeoutMs?: number
}

/**
 * Creates a client that sends the workflow's token to GitHub's API origin only, for one repository.
 */
export function createGithubClient({
	repository,
	token,
	request = fetch,
	signal,
	headerTimeoutMs = builtInLimits.githubRequestMs,
	answerTimeoutMs = limitSettings.github.defaultValue,
}: GithubClientOptions): GithubClient {
	if (!/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/i.test(repository)) {
		throw new UserError("GITHUB_REPOSITORY is not an owner and a repository name.")
	}
	const send = async (method: string, path: string, body?: unknown): Promise<GithubResponse> => {
		// build the address under the repository and keep redirects off
		const route = path.split("?")[0] ?? path
		const hasBody = body !== undefined
		const init: RequestInit = {
			method,
			redirect: "manual",
			headers: { ...toGithubHeaders({ token }), ...(hasBody && { "content-type": "application/json" }) },
			...(hasBody && { body: JSON.stringify(body) }),
		}

		// time the headers apart from the whole answer, so a large page that streams slowly still arrives
		try {
			return await requestWithHeaderTimeout({
				request,
				url: `${apiOrigin}/repos/${repository}${path}`,
				init,
				headerTimeoutMs,
				answerTimeoutMs,
				signal,
				readAnswer: (response) => readResponse(response, route),
			})
		} catch (error) {
			// rethrow every failure except a timeout
			if (!(error instanceof RequestTimeoutError)) {
				throw error
			}

			// name the wait that ran out
			const timeoutText =
				error.kind === "headers"
					? `sent no answer within ${toDurationText(headerTimeoutMs)}`
					: `took longer than ${toDurationText(answerTimeoutMs)} to send its answer`
			throw new GithubTimeoutError(`GitHub ${timeoutText} at ${route}. Run the job again in a minute.`)
		}
	}

	// request each page on the caller's own path. the token never follows an address a header names
	// a failed page or a body that holds no list carries no items
	const readPages = async function* (
		path: string,
		readItems = (body: unknown): unknown => body,
	): AsyncGenerator<{ status: number; items?: unknown[]; hasNext: boolean }> {
		for (let page = 1; page <= maxPages; page++) {
			const answer = await send("GET", `${path}${path.includes("?") ? "&" : "?"}page=${page}`)
			const pageItems = readItems(answer.body)
			const items = answer.status === 200 && Array.isArray(pageItems) ? pageItems : undefined
			yield { status: answer.status, items, hasNext: answer.hasNext }
		}
	}

	// stop at a failed page
	const getAll = async (path: string, readItems?: (body: unknown) => unknown): Promise<GithubListing> => {
		const items: unknown[] = []
		for await (const page of readPages(path, readItems)) {
			if (!page.items) {
				return { status: page.status }
			}

			// keep each page's items and answer with them all at the last page
			items.push(...page.items)
			if (!page.hasNext) {
				return { status: 200, items }
			}
		}

		// fail closed instead of answering from part of the list
		throw new UserError(
			`GitHub lists more than ${maxPages} pages at ${path.split("?")[0]}. The workflow stops instead of reading part of the list.`,
		)
	}

	// stop at the first page that holds a match, and answer no match past the bound
	const find = async (path: string, isMatch: (item: unknown) => boolean): Promise<GithubMatch> => {
		for await (const page of readPages(path)) {
			if (!page.items) {
				return { status: page.status }
			}

			// answer with the first match, or with none on the last page
			const item = page.items.find(isMatch)
			if (item !== undefined || !page.hasNext) {
				return { status: 200, item }
			}
		}
		return { status: 200 }
	}

	// expose the reads and the write that share one token
	return { repository, get: (path) => send("GET", path), getAll, find, send }
}

// name a used-up request limit apart from a rejected token or a missing permission
async function readResponse(response: Response, route: string): Promise<GithubResponse> {
	const rateLimit = readGithubRateLimit(response)
	if (rateLimit) {
		await response.body?.cancel()
		throw new UserError(toRateLimitMessage(rateLimit.retryAt))
	}

	// name the permissions for a rejected token
	if (response.status === 401 || response.status === 403) {
		await response.body?.cancel()
		throw new UserError(
			`GitHub rejected the workflow's token with ${response.status}. Grant the permissions the CI guide lists for this workflow.`,
		)
	}
	const hasNext = /<[^>]*>\s*;\s*rel="next"/.test(response.headers.get("link") ?? "")
	return { status: response.status, body: await readJson(response, route), hasNext }
}

// read a JSON body within the byte bound, or nothing when the answer has none
async function readJson(response: Response, route: string): Promise<unknown> {
	if (!response.body) {
		return undefined
	}

	// stop at the bound instead of answering from part of a page
	const bytes = await readBoundedBytes(response.body, maxResponseBytes)
	if (!bytes) {
		throw new UserError(
			`GitHub sent more than ${maxResponseBytes / 1024 / 1024} MiB at ${route}. The workflow stops instead of reading part of the answer.`,
		)
	}

	// treat an empty body or one that is not JSON as no body
	try {
		return bytes.byteLength ? JSON.parse(Buffer.from(bytes).toString("utf8")) : undefined
	} catch {
		return undefined
	}
}

/**
 * Reads a property path from an untyped answer, or nothing when any step is missing.
 */
export function readProperty(value: unknown, ...keys: (string | number)[]): unknown {
	let current = value
	for (const key of keys) {
		// stop at anything that is not an object holding the key
		if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) {
			return undefined
		}
		current = (current as Record<string | number, unknown>)[key]
	}
	return current
}

// name the UTC time the limit lifts, when GitHub names one
function toRateLimitMessage(retryAt: number | undefined): string {
	if (retryAt === undefined) {
		return "GitHub's request limit for the workflow's token is used up. Run the job again in an hour."
	}
	return `GitHub's request limit for the workflow's token is used up until ${toUtcTime(retryAt)}. Run the job again then.`
}
