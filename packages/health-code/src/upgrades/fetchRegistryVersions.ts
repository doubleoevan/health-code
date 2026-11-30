import { z } from "zod"
import { builtInLimits, limitSettings } from "../limitSettings.ts"
import { toLimit } from "../readLimitSettings.ts"
import { readOwnProperty } from "../readOwnProperty.ts"
import { forEachConcurrently } from "./forEachConcurrently.ts"
import { ResponseTooLargeError, readBoundedJson } from "./readBoundedJson.ts"
import { isExcluded, type ReleaseAge } from "./readCommittedReleaseAge.ts"
import { selectRegistryVersions } from "./selectRegistryVersions.ts"

// one package's selected versions, or the reason its lookup produced none
export const registryResultSchema = z.union([
	z.array(z.string()),
	z.enum(["timed-out", "stage-timed-out", "unavailable", "too-large"]),
])
type RegistryResult = z.infer<typeof registryResultSchema>
export type RegistryFailure = Exclude<RegistryResult, string[]>
type RegistryRequest = (url: string, options: RequestInit) => Promise<Response>

export type RegistryOptions = {
	includePrevious?: boolean
	releaseAge?: ReleaseAge
	request?: RegistryRequest
	signal?: AbortSignal

	// the requests in flight and the largest record the caller's memory allows, which replaces both lookups' bounds
	registryConcurrency?: number
	maxRegistryResponseBytes?: number
}

// publish dates need the larger metadata response. each lookup's timer covers the headers, and the caller's stage the body
const summaryLookup = {
	accept: "application/vnd.npm.install-v1+json",
	headersMs: builtInLimits.registrySummaryHeadersMs,
	maxBytes: builtInLimits.registrySummaryBytes,
}
const datedLookup = {
	accept: "application/json",
	headersMs: builtInLimits.registryDatedHeadersMs,
	maxBytes: limitSettings.registryResponseSize.defaultValue,
}
type LookupSettings = typeof summaryLookup

export type RegistryRecord = { versions: Record<string, unknown>; time?: unknown; modified?: unknown }

type RecordRequestOptions = { name: string; lookup: LookupSettings; options: RegistryOptions }
type SummaryRequestOptions = { name: string; releaseAge: ReleaseAge | undefined; options: RegistryOptions }

/**
 * Fetches registry versions with a bounded number of requests in flight.
 */
export async function fetchRegistryVersions(
	names: string[],
	options: RegistryOptions = {},
): Promise<Record<string, RegistryResult>> {
	const output: Record<string, RegistryResult> = Object.create(null)

	// start as many workers as the caller's limit allows, or four when publish dates are needed
	await forEachConcurrently({
		items: names.filter(isPackageName),
		concurrency: options.registryConcurrency ?? (options.releaseAge ? 4 : 16),
		work: async (name) => {
			output[name] = options.signal?.aborted ? "stage-timed-out" : await fetchPackage(name, options)
		},
	})
	return output
}

/**
 * Returns the bound a package's record passed when its lookup was too large: the caller's, or the dated lookup's when
 * a minimum release age applies to the package and the summary lookup's otherwise.
 */
export function toRegistryRecordBound(name: string, options: RegistryOptions): number {
	const isDated = options.releaseAge && !isExcluded(name, options.releaseAge)
	return options.maxRegistryResponseBytes ?? (isDated ? datedLookup : summaryLookup).maxBytes
}

/**
 * Accepts scoped and unscoped package names with a single package path segment.
 */
export function isPackageName(name: string): boolean {
	return /^(?:@[a-z\d_.-]+\/)?(?!\.{1,2}$)[a-z\d_.-]+$/i.test(name)
}

/**
 * Reads one package's registry record, with publish dates only when an age applies to a recently modified package.
 */
export async function fetchRegistryRecord(
	name: string,
	options: RegistryOptions,
): Promise<{ record: RegistryRecord; releaseAge?: ReleaseAge } | RegistryFailure> {
	// skip the release age for an exempt package and answer from the summary when it holds every answer
	const releaseAge = options.releaseAge && !isExcluded(name, options.releaseAge) ? options.releaseAge : undefined
	const summary = await requestSummary({ name, releaseAge, options })
	if (summary !== undefined) {
		return summary
	}
	const dated = await requestRecord({ name, lookup: datedLookup, options })
	return typeof dated === "string" ? dated : { record: dated, releaseAge }
}

// return nothing when publish dates are needed, which frees the summary before the larger record arrives
async function requestSummary({
	name,
	releaseAge,
	options,
}: SummaryRequestOptions): Promise<{ record: RegistryRecord } | RegistryFailure | undefined> {
	const summary = await requestRecord({ name, lookup: summaryLookup, options })
	if (!releaseAge) {
		return typeof summary === "string" ? summary : { record: summary }
	}

	// skip the dated request for a package not modified inside the age window
	const modified = typeof summary === "string" ? Number.NaN : Date.parse(String(summary.modified))
	return typeof summary !== "string" && modified <= releaseAge.publishedBefore ? { record: summary } : undefined
}

/**
 * Lists a record's releases that are not deprecated and are old enough to install.
 */
export function toInstallableDependencyVersions(record: RegistryRecord, releaseAge?: ReleaseAge): string[] {
	// exclude deprecated releases
	const undeprecatedVersions = Object.entries(record.versions)
		.filter(([, release]) => !isDeprecated(release))
		.map(([version]) => version)

	// drop releases that are too new
	return undeprecatedVersions.filter(
		(version) => !releaseAge || readPublishTime(record, version) <= releaseAge.publishedBefore,
	)
}

/**
 * Checks whether the registry marks a release as deprecated.
 */
export function isDeprecated(release: unknown): boolean {
	return Boolean(readOwnProperty(release, "deprecated"))
}

/**
 * Reads the time a version was published, which is not a number when the record has no date for it.
 */
export function readPublishTime(record: RegistryRecord, version: string): number {
	return Date.parse(String(readOwnProperty(record.time, version)))
}

async function fetchPackage(name: string, options: RegistryOptions): Promise<RegistryResult> {
	const lookup = await fetchRegistryRecord(name, options)
	if (typeof lookup === "string") {
		return lookup
	}

	// choose the latest of each major among the installable releases
	const installableDependencyVersions = toInstallableDependencyVersions(lookup.record, lookup.releaseAge)
	return selectRegistryVersions(installableDependencyVersions, options.includePrevious ?? false)
}

async function requestRecord({
	name,
	lookup,
	options,
}: RecordRequestOptions): Promise<RegistryRecord | RegistryFailure> {
	// bound the headers by the lookup's timer and the whole request by the caller's stage, or the registry default
	const headerTimeout = new AbortController()
	const timer = setTimeout(() => headerTimeout.abort(), lookup.headersMs)
	const stageSignal = options.signal ?? AbortSignal.timeout(limitSettings.registry.defaultValue)
	const signal = AbortSignal.any([stageSignal, headerTimeout.signal])
	const request = options.request ?? fetch

	// read the caller's record bound, or the lookup's own
	const maxBytes =
		options.maxRegistryResponseBytes === undefined
			? lookup.maxBytes
			: toLimit("registryResponseSize", options.maxRegistryResponseBytes)
	try {
		const response = await request(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
			headers: { accept: lookup.accept },
			redirect: "error",
			signal,
		})
		clearTimeout(timer)

		// Release the connection before this worker takes another package.
		if (!response.ok) {
			await response.body?.cancel()
			return "unavailable"
		}

		// read the response within its bound
		const record = (await readBoundedJson(response, { maxBytes })) as { versions?: unknown } | null

		// reject a response without a versions map
		const versions = record?.versions
		if (!versions || typeof versions !== "object" || Array.isArray(versions)) {
			return "unavailable"
		}

		// keep only each release's deprecation, so a large record is not held whole while the menu builds
		const releases = Object.entries(versions).map(([version, release]) => [version, toCompactRelease(release)])
		return { ...(record as RegistryRecord), versions: Object.fromEntries(releases) }
	} catch (error) {
		// name the timeout that applied to this lookup
		const timeout = options.signal ? headerTimeout.signal : AbortSignal.any([headerTimeout.signal, stageSignal])
		return toLookupFailure(error, { options, timeout })
	} finally {
		clearTimeout(timer)
	}
}

// keep a release's deprecation alone
function toCompactRelease(release: unknown): { deprecated?: unknown } {
	const deprecated = readOwnProperty(release, "deprecated")
	return deprecated === undefined ? {} : { deprecated }
}

// classify why a registry request produced no record
function toLookupFailure(
	error: unknown,
	{ options, timeout }: { options: RegistryOptions; timeout: AbortSignal },
): RegistryFailure {
	// report a record past its bound as too large. a retry under the same bound gives the same answer
	if (error instanceof ResponseTooLargeError) {
		return "too-large"
	}

	// name the deadline that ended the request
	if (options.signal?.aborted) {
		return "stage-timed-out"
	}
	return timeout.aborted ? "timed-out" : "unavailable"
}
