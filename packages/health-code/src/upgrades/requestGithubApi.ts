import { InspectionError } from "../contracts.ts"
import { builtInLimits, limitSettings, mebibyte } from "../limitSettings.ts"
import { toDurationText } from "../toLimitText.ts"
import { RequestTimeoutError, requestWithHeaderTimeout } from "./requestWithHeaderTimeout.ts"
import { toUtcTime } from "./toUtcTime.ts"

const apiOrigin = "https://api.github.com"
const maxRedirects = 4
const defaultRetryMs = 60000

// one caller's requests to a public repository, with the rate limit GitHub last reported
export type GithubSession = {
	repository: string
	githubToken?: string
	request: typeof fetch
	signal: AbortSignal

	// the GitHub read limit's own timer, which tells its deadline apart from the caller's
	githubTimeoutSignal?: AbortSignal

	// the requests sent and body bytes read so far, the requests left and the time the rate limit resets
	requestCount: number
	bytesRead?: number
	remainingRequestCount?: number
	resetAt?: number
}

/**
 * Sends one bounded request to GitHub's API and follows redirects that stay on its origin.
 */
export async function requestGithubApi(
	session: GithubSession,
	{ path, accept }: { path: string; accept: string },
): Promise<Response> {
	let url = `${apiOrigin}${path}`
	for (let hop = 0; hop <= maxRedirects; hop++) {
		// return every answer that is not a redirect
		const response = await sendRequest(session, { url, accept })
		const location = response.headers.get("location")
		if (![301, 302, 307, 308].includes(response.status) || !location) {
			return checkResponse(session, response)
		}

		// follow a renamed repository only within the api origin
		await response.body?.cancel()
		const target = new URL(location, url)
		if (target.origin !== apiOrigin || target.username || target.password) {
			break
		}
		url = target.href
	}

	// reject a redirect chain that leaves the origin or never settles
	throw new InspectionError("github-unavailable", "GitHub redirected the request somewhere unexpected. Try again.")
}

/**
 * Builds the error for a used-up rate limit, with the time it lifts.
 */
export function toRateLimitError(session: GithubSession, retryAt = Date.now() + defaultRetryMs): InspectionError {
	const retryTimestamp = new Date(retryAt).toISOString()
	const time = toUtcTime(retryTimestamp)
	const error = new InspectionError(
		"github-rate-limit",
		session.githubToken
			? `GitHub's limit for this token is used up until ${time}. Try again then.`
			: `GitHub's limit for requests without a token is used up until ${time}. Supply a GitHub token or try again then.`,
	)
	error.retryAt = retryTimestamp
	return error
}

/**
 * Tells a caller's cancellation apart from a passed deadline, and names how much a slow read received and the GitHub
 * read limit when its own timer ended the read.
 */
export function toAbortError({
	signal,
	bytesRead = 0,
	githubTimeoutSignal,
}: Pick<GithubSession, "signal" | "bytesRead" | "githubTimeoutSignal">): InspectionError {
	const isDeadline = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
	const received = `${(bytesRead / mebibyte).toFixed(1)} MiB`
	if (!isDeadline) {
		return toCancelledError()
	}
	return githubTimeoutSignal?.aborted && signal.reason === githubTimeoutSignal.reason
		? new InspectionError(
				"deadline",
				`Reading the repository from GitHub reached the ${limitSettings.github.option} limit after ${received}.`,
			)
		: new InspectionError("deadline", `Reading the repository from GitHub took too long after ${received}.`)
}

/**
 * Throws the cancelled error once the caller's signal is aborted.
 */
export function throwIfCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw toCancelledError()
	}
}

/**
 * Builds the headers of a request to GitHub's API: the media type, the API version, the client name and the token.
 */
export function toGithubHeaders({
	token,
	accept = "application/vnd.github+json",
}: {
	token?: string
	accept?: string
} = {}): Record<string, string> {
	return {
		accept,
		"x-github-api-version": "2022-11-28",
		"user-agent": "health-code",
		...(token && { authorization: `Bearer ${token}` }),
	}
}

/**
 * Reads whether GitHub limited a response, with the time the limit lifts when GitHub names one: the wait in seconds
 * it asks for or the reset it reports.
 */
export function readGithubRateLimit(response: Response): { retryAt?: number } | undefined {
	// detect a rate limit by no requests left or a wait in seconds
	const retryAfter = readHeaderNumber(response, "retry-after")
	const hasLimitHeader = readHeaderNumber(response, "x-ratelimit-remaining") === 0 || retryAfter !== undefined
	if (response.status !== 429 && !(response.status === 403 && hasLimitHeader)) {
		return undefined
	}

	// take the wait GitHub asks for over the reset it reports
	const resetSeconds = readHeaderNumber(response, "x-ratelimit-reset")
	if (retryAfter !== undefined && retryAfter >= 0) {
		return { retryAt: Date.now() + retryAfter * 1000 }
	}
	return resetSeconds === undefined ? {} : { retryAt: resetSeconds * 1000 }
}

function toCancelledError(): InspectionError {
	return new InspectionError("cancelled", "The request was stopped.")
}

async function sendRequest(
	session: GithubSession,
	{ url, accept }: { url: string; accept: string },
): Promise<Response> {
	// send the token to the api origin only, and give GitHub a fixed wait for its headers however long the body takes
	session.requestCount++
	try {
		return await requestWithHeaderTimeout({
			request: session.request,
			url,
			init: { headers: toGithubHeaders({ token: session.githubToken, accept }), redirect: "manual" },
			headerTimeoutMs: builtInLimits.githubRequestMs,
			signal: session.signal,
		})
	} catch (error) {
		// keep a cancellation, a passed deadline and missing headers apart from an unreachable api
		if (session.signal.aborted) {
			throw toAbortError(session)
		}

		// say whether the headers timed out or the request failed
		const reason =
			error instanceof RequestTimeoutError
				? `sent no response within ${toDurationText(builtInLimits.githubRequestMs)}`
				: "did not answer"
		throw new InspectionError("github-unavailable", `GitHub ${reason}. Try again in a minute.`)
	}
}

async function checkResponse(session: GithubSession, response: Response): Promise<Response> {
	// remember the rate limit that the last response reported
	const resetSeconds = readHeaderNumber(response, "x-ratelimit-reset")
	session.remainingRequestCount = readHeaderNumber(response, "x-ratelimit-remaining") ?? session.remainingRequestCount
	session.resetAt = resetSeconds === undefined ? session.resetAt : resetSeconds * 1000

	// let the caller interpret a found, a missing and an invalid object
	if (response.ok || response.status === 404 || response.status === 422) {
		return response
	}
	await response.body?.cancel()
	throw toResponseError(session, response)
}

function readHeaderNumber(response: Response, name: string): number | undefined {
	const header = response.headers.get(name)
	return header !== null && Number.isFinite(Number(header)) ? Number(header) : undefined
}

function toResponseError(session: GithubSession, response: Response): InspectionError {
	if (response.status === 401) {
		return new InspectionError(
			"github-token-rejected",
			"GitHub rejected the token. Check that it is valid and try again.",
		)
	}

	// name the time a rate limit lifts, or the last reset GitHub reported
	const rateLimit = readGithubRateLimit(response)
	if (rateLimit) {
		return toRateLimitError(session, rateLimit.retryAt ?? session.resetAt)
	}

	// report a blocked repository apart from a failing api
	if (response.status === 403 || response.status === 451) {
		return new InspectionError(
			"repository-unavailable",
			"GitHub does not serve this repository. Check that it is public and try again.",
		)
	}
	return new InspectionError("github-unavailable", `GitHub answered ${response.status}. Try again in a minute.`)
}
