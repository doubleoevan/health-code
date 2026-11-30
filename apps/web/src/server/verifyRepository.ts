import {
	builtInLimits,
	readBoundedBytes,
	readGithubRateLimit,
	requestWithHeaderTimeout,
	toRepositoryUrl,
} from "health-code"
import licenses from "spdx-license-list"
import { type GithubReadCache, maxRecordBytes, requestWithEtag } from "./cacheGithubReads.ts"
import { type InspectionSource, SiteError } from "./inspectionSource.ts"
import { AdmissionError, type RepositoryHead, toRateLimitMessage } from "./recordAdmissions.ts"

// give GitHub a minute for the whole answer
const answerTimeoutMs = 60_000

// end a head lookup, every hop included, before the server's 60 second idle timeout drops the visitor's connection
const defaultResolveTimeoutMs = 45_000
const unavailableMessage = "GitHub could not verify the repository right now. Please try again."

/**
 * Reads repository records, branch heads and licenses from GitHub with the site's token, conditionally when the cache
 * holds an earlier answer.
 */
export function createRepositoryLookup({
	token,
	request = fetch,
	cache,
	headerTimeoutMs = builtInLimits.githubRequestMs,
	resolveTimeoutMs = defaultResolveTimeoutMs,
}: {
	token?: string
	request?: typeof fetch
	cache?: GithubReadCache
	headerTimeoutMs?: number
	resolveTimeoutMs?: number
} = {}): Pick<InspectionSource, "verify" | "license" | "resolve" | "githubQuota"> {
	// the requests GitHub last said this token has left, and when the count resets
	let quota: { remaining: number; resetAt: number } | undefined
	function recordQuota(response: Response): void {
		const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? Number.NaN)
		const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN)
		if (Number.isFinite(remaining) && Number.isFinite(reset)) {
			quota = { remaining, resetAt: reset * 1000 }
		}
	}

	// time each request to its headers, and leave the body to the answer's own time limit
	const requestWithinHeaderTime = ((url: string | URL | Request, init?: RequestInit): Promise<Response> =>
		requestWithHeaderTimeout({ request, url, init, headerTimeoutMs, answerTimeoutMs })) as typeof fetch

	async function metadata(url: string, signal?: AbortSignal): Promise<Response> {
		// Follow repository renames only within the authenticated GitHub API origin.
		const headers = { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }
		for (let hop = 0; hop < 4; hop++) {
			const response = await requestWithEtag({
				cache,
				request: requestWithinHeaderTime,
				url,
				init: { headers, redirect: "manual", signal },
			}).catch(() => null)
			if (!response) {
				throw new SiteError(unavailableMessage)
			}
			recordQuota(response)
			if (![301, 302, 307, 308].includes(response.status)) {
				return response
			}

			// Release the redirect body before following the next location.
			await response.body?.cancel()
			const next = toRedirect(url, response.headers.get("location"))
			if (!next) {
				break
			}

			// Retry with the verified same-origin location.
			url = next
		}
		throw new SiteError("GitHub could not verify the repository redirect.")
	}

	// derive metadata paths under the trusted github api origin
	const endpoint = (repositoryUrl: string): string => `https://api.github.com/repos${new URL(repositoryUrl).pathname}`
	return {
		githubQuota: () => quota,
		async resolve(repositoryUrl): Promise<RepositoryHead> {
			const url = endpoint(repositoryUrl)
			const signal = AbortSignal.timeout(resolveTimeoutMs)

			// Check fresh repository visibility before cache lookup.
			const response = await metadata(url, signal)
			throwIfRateLimited(response)
			if (!response.ok) {
				await response.body?.cancel()
				if (response.status === 404) {
					throw new SiteError(
						"GitHub couldn’t find a public repository at this URL. Check the address and make sure the repository is public.",
					)
				}
				throw new AdmissionError(503, "GitHub could not verify this repository right now. Please try again.")
			}

			// Require public metadata and a nonnegative GitHub size.
			const repo = await readJson(response)
			if (
				repo.private !== false ||
				repo.visibility !== "public" ||
				!Number.isSafeInteger(repo.size) ||
				// Validate the immutable repository identity and branch name.
				repo.size < 0 ||
				!Number.isSafeInteger(repo.id) ||
				!repo.default_branch
			) {
				throw new SiteError("A public repository with a known size is required.")
			}

			// Resolve the actual default branch before cache lookup, including on hits.
			const branch = await metadata(`${url}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`, signal)
			throwIfRateLimited(branch)
			if (!branch.ok) {
				await branch.body?.cancel()
				throw new SiteError("GitHub could not verify the current commit.")
			}

			// Accept only the full commit hash returned by GitHub.
			const revision = (await readJson(branch)).object?.sha
			if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) {
				throw new SiteError("GitHub returned an invalid revision.")
			}
			const canonicalUrl = repo.full_name ? toRepositoryUrl("https://github.com/" + repo.full_name) : repositoryUrl
			return { repositoryId: String(repo.id), sizeKiB: repo.size, revision, canonicalUrl }
		},
		async verify(repositoryUrl: string, admission?: { repositoryId: string; maxSizeKiB: number }): Promise<void> {
			// discard error response bodies before classifying lookup failures
			const response = await metadata(endpoint(repositoryUrl)).catch(() => null)
			if (response && !response.ok) {
				await response.body?.cancel()
			}
			if (response?.status === 404) {
				throw new SiteError(
					"GitHub couldn’t find a public repository at this URL. Check the address and make sure the repository is public.",
				)
			}

			// distinguish transient verification failures from a missing repository
			if (!response?.ok) {
				throw new SiteError("GitHub could not verify this repository right now. Please try again.")
			}

			// require an explicitly public repository before inspection
			const repository = await readJson(response)
			if (repository.private !== false || (repository.visibility !== undefined && repository.visibility !== "public")) {
				throw new SiteError("This repository must be public before Health Code can inspect it.")
			}

			// Recheck identity and current size before starting a previously queued checkout.
			if (
				admission &&
				(String(repository.id) !== admission.repositoryId ||
					!Number.isSafeInteger(repository.size) ||
					// Reject size metadata that cannot support a paid checkout.
					repository.size < 0 ||
					repository.size > admission.maxSizeKiB)
			) {
				throw new SiteError("The repository identity or size changed while queued. Submit the repository again.")
			}
		},
		async license(repository: { url: string; commit: string }): Promise<string | null> {
			// resolve the license at the inspected commit
			const url = new URL(`${endpoint(repository.url)}/license`)
			url.searchParams.set("ref", repository.commit)
			const response = await metadata(url.href)
			if (!response.ok) {
				await response.body?.cancel()
				return null
			}

			// accept only known licenses with osi approval
			const id: unknown = (await readJson(response)).license?.spdx_id
			if (typeof id !== "string" || !Object.hasOwn(licenses, id)) {
				return null
			}
			return licenses[id]?.osiApproved ? id : null
		},
	}
}

// read a JSON answer up to its size, inside the answer's time limit
// biome-ignore lint/suspicious/noExplicitAny: GitHub's answers are checked field by field after parsing
async function readJson(response: Response): Promise<any> {
	// treat a missing, oversized, late or malformed answer as GitHub being unavailable
	try {
		const bytes = response.body && (await readBoundedBytes(response.body, maxRecordBytes))
		if (!bytes) {
			throw new Error("GitHub sent no answer or one past its size limit")
		}

		// parse the answer the callers check field by field
		return JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		throw new SiteError(unavailableMessage)
	}
}

// stop the lookup with the time GitHub's rate limit lifts, when GitHub names one
function throwIfRateLimited(response: Response): void {
	const retryAt = readGithubRateLimit(response)?.retryAt
	if (retryAt !== undefined) {
		void response.body?.cancel()
		throw new AdmissionError(503, toRateLimitMessage(retryAt))
	}
}

function toRedirect(base: string, location: string | null): string | undefined {
	if (!location) {
		return
	}
	const next = new URL(location, base)

	// Keep the optional GitHub credential within its approved HTTPS origin.
	if (next.origin === "https://api.github.com" && !next.username && !next.password) {
		return next.href
	}
}
