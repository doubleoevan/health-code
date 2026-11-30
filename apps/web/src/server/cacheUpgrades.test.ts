import { expect } from "bun:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { UpgradeFeatures } from "health-code"
import { replayRepositoryUrl } from "../report.ts"
import { LaunchService } from "./admitInspections.ts"
import { ReleaseFeatureCache } from "./cacheReleaseFeatures.ts"
import { toLaunchLimits } from "./launchLimits.ts"
import { publishReport } from "./publishReport.ts"
import { createReplaySource } from "./replayInspection.ts"
import { InspectionStore } from "./storeInspections.ts"

test("a deployed commit starts a fresh cache and keeps previous reports readable", async () => {
	const store = new InspectionStore(":memory:")
	const source = createReplaySource(async () => {})
	const options = {
		input: replayRepositoryUrl,
		request: { identify: () => ({ visitor: "browser", network: "network" }), challenge: undefined, hostname: "local" },
		source,
		store,
		workerAvailable: () => true,
		wake: () => {},
	}

	// Recreate the service on the same database for each simulated deployment.
	const launch = (revision: string): LaunchService => new LaunchService({ NF_DEPLOYMENT_SHA: revision }, true)
	const first = await launch("first").admit(options)
	const output = await source.inspect(replayRepositoryUrl, () => {})
	store.finish(first.id, publishReport(output, "MIT"))
	assert.deepEqual(await launch("first").admit(options), { ...first, reused: true })

	// Reuse the new inspection within its deployment.
	const next = await launch("second").admit(options)
	assert.notEqual(next.id, first.id)
	assert.deepEqual(await launch("second").admit(options), { ...next, reused: true })

	// Resume an inspection queued by an older release without a second charge.
	const third = launch("third")
	third.resumeQueued(store)
	assert.deepEqual(await third.admit(options), { ...next, reused: true })
	assert.equal(store.snapshot(first.id)?.state, "complete")
	store.database.close()
})

test("incomplete reports allow retries and confirmed upgrade failures can be reused", async () => {
	const source = createReplaySource(async () => {})
	for (const outcome of [
		"registry",
		"baseline",
		"untested",
		"confirmed failure",
		"no upgrades",
		"test timeout",
		"install timeout",
		"inspection time limit",
		"baseline only",
	]) {
		const store = new InspectionStore(":memory:")
		const input = {
			head: { repositoryId: "fixture", sizeKiB: 1, revision: "a".repeat(40) },
			key: "same",
			identity: { visitor: "visitor", network: "network" },
			limits: toLaunchLimits({}),
			now: Date.now(),
			enqueue: () => store.enqueue(replayRepositoryUrl),
		}

		// Publish each outcome through the same transaction as a live inspection.
		const first = store.admission.admit(input)
		const output = await source.inspect(replayRepositoryUrl, () => {})
		const failed = { status: "failed" as const, evidence: [], failingTests: [] }
		switch (outcome) {
			case "registry":
				output.report.selection.registryLookupIssue = "Registry lookup timed out"
				break

			// Preserve the failure that blocked baseline comparisons.
			case "baseline":
				output.report.baseline.typecheck = failed
				break

			// Distinguish an inconclusive upgrade from a confirmed regression.
			case "untested":
				output.report.upgrades[0]!.verdict = "Untested"
				break
			case "confirmed failure":
				output.report.upgrades[0]!.verdict = "Can't fix"
				output.report.upgrades[0]!.result = failed
				break

			// Retry a timed-out baseline even when the registry found no upgrades.
			case "test timeout":
				output.report.baseline.tests = { status: "untested", reason: "command-timeout", evidence: [] }
				output.report.upgrades = []
				break

			// Retry a Baseline install that reached its check limit or a report the inspection deadline stopped.
			case "install timeout":
				output.report.baseline.install = {
					status: "untested",
					reason: "command-timeout",
					detail: "The install step reached its 10-minute limit.",
					evidence: [],
				}
				output.report.upgrades = []
				break
			case "inspection time limit":
				output.report.stoppedReason = "The inspection reached its time limit. Last step: install."
				break

			// Retry a report that ran the Baseline without upgrades.
			case "baseline only":
				output.report.selection.limit = 0
				output.report.upgrades = []
				break

			// Cache a genuine empty upgrade menu.
			case "no upgrades":
				output.report.upgrades = []
		}

		// Preserve the original report for every outcome.
		store.finish(first.id, publishReport(output, "MIT"))
		const next = store.admission.admit(input)
		assert.equal(next.id === first.id, outcome === "confirmed failure" || outcome === "no upgrades", outcome)
		assert.equal(store.snapshot(first.id)?.state, "complete")
		store.database.close()
	}
})

test("a partial report caches only the exact completed upgrade and links its proof", async () => {
	const store = new InspectionStore(":memory:")
	const source = createReplaySource(async () => {})
	const output = await source.inspect(replayRepositoryUrl, () => {})
	const { report } = output
	const finished = report.upgrades[0]!

	// Leave the second target eligible for a retry.
	const skipped = { ...finished, dependency: "skipped", coverage: "skipped" as const, verdict: "Untested" as const }
	report.upgrades.push(skipped)
	report.stoppedReason = "The sandbox became unavailable."

	// Admit a retry at the same commit with a higher selection limit.
	function admit(release: string, limit: number): string {
		return store.admission.admit({
			head: { repositoryId: "fixture", sizeKiB: 1, revision: report.repository.commit },
			key: JSON.stringify(["fixture", report.repository.commit, "library", release, limit]),
			identity: { visitor: "visitor", network: "network" },
			limits: toLaunchLimits({ HEALTH_CODE_DAILY_COST_USD: "50", HEALTH_CODE_MAX_COST_USD: "5" }),
			now: Date.now(),
			enqueue: () => store.enqueue(replayRepositoryUrl),
		}).id
	}

	// Keep the immutable report after admitting additional work.
	const original = admit("release", 2)
	store.finish(original, publishReport(output, "MIT"))
	const retry = admit("release", 3)
	const lookup = store.upgrades.reader(retry)

	// Reject changed commits, targets, workspace versions and releases.
	assert.equal(lookup(report.repository, finished)?.reusedFromInspectionId, original)
	assert.equal(lookup(report.repository, skipped), undefined)
	assert.equal(lookup({ ...report.repository, commit: "b".repeat(40) }, finished), undefined)
	assert.equal(lookup(report.repository, { ...finished, to: "9.0.0" }), undefined)
	assert.equal(lookup(report.repository, { ...finished, from: { ".": "0.1.0" } }), undefined)
	assert.equal(store.upgrades.reader(admit("new", 3))(report.repository, finished), undefined)
	store.database.close()
})

test("a reused upgrade reads a large Patch back from its file, and is not reused once the file is gone", async () => {
	const folder = mkdtempSync(join(tmpdir(), "health-code-reuse-"))
	const store = new InspectionStore(join(folder, "inspections.sqlite"))
	try {
		// give the finished upgrade a 2 MiB Patch
		const output = await createReplaySource(async () => {}).inspect(replayRepositoryUrl, () => {})
		const { report } = output
		const finished = report.upgrades[0]!
		const patch = finished.patches.find((item) => item.role === "upgrade")!
		const mailbox = `From widget\n${"x".repeat(2 * 1024 * 1024)}`
		const digest = createHash("sha256").update(mailbox).digest("hex")
		finished.patches = [{ ...patch, id: digest, digest, mailbox, prerequisite: undefined }]

		// admit the original and a retry in the same scope
		const admit = (): string =>
			store.admission.admit({
				head: { repositoryId: "fixture", sizeKiB: 1, revision: report.repository.commit },
				key: JSON.stringify(["fixture", report.repository.commit, "library", "release", 2]),
				identity: { visitor: "visitor", network: "network" },
				limits: toLaunchLimits({ HEALTH_CODE_DAILY_COST_USD: "50", HEALTH_CODE_MAX_COST_USD: "5" }),
				now: Date.now(),
				enqueue: () => store.enqueue(replayRepositoryUrl),
			}).id
		const original = admit()
		store.finish(original, publishReport(output, "MIT"))
		store.database
			.query("UPDATE admissions SET cacheKey=json_insert(cacheKey,'$[#]','released') WHERE id=?")
			.run(original)
		const lookup = store.upgrades.reader(admit())

		// restore the mailbox from its file, then decline once the file is removed
		assert.equal(lookup(report.repository, finished)?.patches[0]?.mailbox, mailbox)
		rmSync(join(folder, "patches", `${digest}.patch`))
		assert.equal(lookup(report.repository, finished), undefined)
	} finally {
		store.database.close()
		rmSync(folder, { recursive: true, force: true })
	}
})

test("an upgrade menu joins only the ready target from the current checkout and release", async () => {
	const store = new InspectionStore(":memory:")
	const source = createReplaySource(async () => {})
	const output = await source.inspect(replayRepositoryUrl, () => {})
	const upgrade = output.report.upgrades[0]
	assert.ok(upgrade)
	const request = {
		identify: () => ({ visitor: "visitor", network: "network" }),
		challenge: undefined,
		hostname: "local",
	}
	const options = { input: replayRepositoryUrl, request, source, store, workerAvailable: () => true, wake: () => {} }

	// Publish a licensed report and request its exact upgrade from a separate upgrade menu.
	const first = new LaunchService({ NF_DEPLOYMENT_SHA: "first" }, true)
	const original = await first.admit(options)
	store.finish(original.id, publishReport(output, "MIT"))
	const choice = { revision: output.report.repository.commit, upgrade }
	assert.deepEqual(await first.admit({ ...options, choice }), { id: original.id, reused: true })

	// Revalidate the head before reuse and keep a different deployment's cache separate.
	await assert.rejects(
		first.admit({ ...options, choice: { ...choice, revision: "b".repeat(40) } }),
		/repository has changed/,
	)
	const next = new LaunchService({ NF_DEPLOYMENT_SHA: "second" }, true)
	assert.equal((await next.admit({ ...options, choice })).reused, false)
	store.database.close()
})

test("a released report keeps the scope that joins tested patches to its upgrade menu", async () => {
	const store = new InspectionStore(":memory:")
	const source = createReplaySource(async () => {})
	const output = await source.inspect(replayRepositoryUrl, () => {})
	const request = {
		identify: () => ({ visitor: "visitor", network: "network" }),
		challenge: undefined,
		hostname: "local",
	}
	const options = { input: replayRepositoryUrl, request, source, store, workerAvailable: () => true, wake: () => {} }
	const launch = new LaunchService({ NF_DEPLOYMENT_SHA: "first" }, true)
	const { id } = await launch.admit(options)
	const admitted = store.database.query<{ key: string }, [string]>("SELECT cacheKey key FROM admissions WHERE id=?")
	const before: unknown[] = JSON.parse(admitted.get(id)?.key ?? "[]")

	// Finish with a registry lookup issue so the report is released for a fresh submission.
	output.report.selection.registryLookupIssue = "Registry lookup timed out"
	store.finish(id, publishReport(output, "MIT"))
	const after: unknown[] = JSON.parse(admitted.get(id)?.key ?? "[]")
	assert.deepEqual(after.slice(0, 4), before.slice(0, 4))
	assert.equal(after.at(-1), "released")
	assert.equal((await launch.admit(options)).reused, false)
	store.database.close()
})

test("a patch that fails only Baseline failures says so without listing them", async () => {
	const source = createReplaySource(async () => {})
	const output = await source.inspect(replayRepositoryUrl, () => {})
	const patch = output.report.upgrades.flatMap((upgrade) => upgrade.patches)[0]
	assert.ok(patch)

	// Fail the same test in the Baseline and in the replayed patch.
	const passed = { status: "passed" as const, evidence: [] }
	const failed = {
		status: "failed" as const,
		evidence: [],
		failingTests: [{ file: "a.test.ts", name: "already broken", workspace: "." }],
	}
	output.report.baseline.tests = failed
	const observed = { complete: true, findings: [] }
	const verification = {
		install: passed,
		typecheck: passed,
		tests: failed,
		installation: observed,
		testNetwork: observed,
		addedCases: [],
	}
	patch.verification = verification
	const checks = publishReport(output, "MIT")
		.card.upgrades.flatMap((upgrade) => upgrade.patches)
		.find((item) => item.digest === patch.digest)?.checks
	assert.equal(checks?.tests, "only the failures from before the upgrade remain")

	// Name a failure the Baseline did not have.
	patch.verification = {
		...verification,
		tests: { ...failed, failingTests: [{ file: "b.test.ts", name: "new", workspace: "." }] },
	}
	const changed = publishReport(output, "MIT")
		.card.upgrades.flatMap((upgrade) => upgrade.patches)
		.find((item) => item.digest === patch.digest)?.checks
	assert.match(changed?.tests ?? "", /^failed · new$/)
})

test("release lookups share a result until its coverage-specific expiry", async () => {
	let now = 0
	let calls = 0
	const cache = new ReleaseFeatureCache(() => now)
	const target = { dependency: "dep", from: { ".": "1.0.0" }, kind: "minor" as const, to: "1.1.0" }
	const load = async (): Promise<UpgradeFeatures> => ({
		features: [],
		sources: [],
		gaps: ++calls === 1 ? ["Unavailable"] : [],
	})

	// Retry a missing release sooner than a complete response.
	await Promise.all([cache.read(target, load), cache.read(target, load)])
	await cache.read(target, load)
	assert.equal(calls, 1)

	// Refresh the incomplete result, then reuse the complete one.
	now += 60000
	await cache.read(target, load)
	now += 60000
	await cache.read(target, load)
	assert.equal(calls, 2)
})

test("release notes lookups stop at the hourly allowance and resume in the next hour", async () => {
	let now = 0
	const cache = new ReleaseFeatureCache(() => now)
	const target = { dependency: "widget", from: { ".": "1.2.0" }, to: "1.3.0", kind: "minor" as const }
	const load = async (): Promise<UpgradeFeatures> => ({ features: [], sources: [], gaps: ["incomplete"] })

	// read a different release on each lookup
	const read = (index: number): Promise<unknown> => cache.read({ ...target, to: `1.3.${index}` }, load)
	for (let index = 0; index < 250; index++) {
		await read(index)
	}

	// check that the next lookup is refused and one in the next hour is served
	await expect(read(250)).rejects.toMatchObject({ status: 503 })
	now += 3600000
	await expect(read(250)).resolves.toBeDefined()
})
