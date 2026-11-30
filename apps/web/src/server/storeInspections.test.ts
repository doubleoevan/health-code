import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { SiteEvent } from "../report.ts"
import { replayRepositoryUrl } from "../report.ts"
import { replay, createTestSite as site } from "./fixtures/createTestSite.ts"
import { toLaunchLimits } from "./launchLimits.ts"
import { maxPatchBytes, publishReport } from "./publishReport.ts"
import { InspectionStore } from "./storeInspections.ts"

test("an online pre-migration backup restores a legacy report and its permanent patch", async () => {
	const folder = mkdtempSync(join(tmpdir(), "health-code-migration-"))
	const path = join(folder, "cards.sqlite")
	const bytes = Buffer.from("archived patch bytes")
	const digest = createHash("sha256").update(bytes).digest("hex")
	const report = {
		version: 1,
		repository: { url: "https://github.com/example/project", commit: "a".repeat(40) },
		upgrades: [],
	}
	try {
		// Recreate the version-two schema with a report previously shared through the site.
		const previous = new Database(path, { create: true })
		previous.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=2;
			CREATE TABLE inspections(id TEXT PRIMARY KEY,repositoryUrl TEXT,state TEXT,message TEXT,report TEXT,libraryId TEXT,created TEXT,updated TEXT);
			CREATE TABLE events(id TEXT,sequence INTEGER,payload TEXT,PRIMARY KEY(id,sequence));
			CREATE TABLE patches(digest TEXT PRIMARY KEY,bytes BLOB);
			CREATE TABLE source_reports(id TEXT PRIMARY KEY,payload TEXT);`)
		previous
			.query(
				"INSERT INTO inspections(id,repositoryUrl,state,report,updated) VALUES('legacy',?,'complete',?,CURRENT_TIMESTAMP)",
			)
			.run(report.repository.url, JSON.stringify(report))
		previous.query("INSERT INTO patches VALUES(?,?)").run(digest, bytes)

		// Exercise the on-disk upgrade with committed changes still present in the WAL.
		const migrated = new InspectionStore(path)
		previous.close()
		assert.deepEqual(migrated.snapshot("legacy")?.card, report)
		assert.deepEqual(Buffer.from((await migrated.patches.read(digest)?.arrayBuffer()) ?? new ArrayBuffer(0)), bytes)
		migrated.database.close()

		// Start a fresh worker directly on the backup and re-open the same evidence.
		const backup = readdirSync(folder).find((name) => name.endsWith(".backup"))
		assert.ok(backup)
		const restored = new InspectionStore(join(folder, backup))
		assert.deepEqual(restored.snapshot("legacy")?.card, report)
		assert.equal(
			createHash("sha256")
				.update(new Uint8Array((await restored.patches.read(digest)?.arrayBuffer()) ?? []))
				.digest("hex"),
			digest,
		)
		restored.database.close()
	} finally {
		rmSync(folder, { recursive: true, force: true })
	}
})

test("an interrupted row settles at the spend it recorded, and a row with no events keeps its full hold", () => {
	const store = new InspectionStore(":memory:")
	const limits = toLaunchLimits({ HEALTH_CODE_MAX_COST_USD: "25", HEALTH_CODE_DAILY_COST_USD: "100" })
	const head = { repositoryId: "1", sizeKiB: 1, revision: "a".repeat(40) }
	const admit = (key: string): string =>
		store.admission.admit({
			key,
			head,
			limits,
			identity: { visitor: key, network: key },
			now: Date.now(),
			enqueue: () => store.enqueue(replayRepositoryUrl),
		}).id
	const fromEvents = admit("events")
	const fromUsage = admit("usage")
	const unmeasured = admit("none")
	for (let claimed = 0; claimed < 3; claimed++) {
		store.claim()
	}

	// record a sandbox started 40 seconds ago on one row, and $3 of settled model usage a minute ago on another
	const started = new Date(Date.now() - 40_000).toISOString()
	const created = { version: 2, type: "sandbox.event", sandboxId: "repository", action: "created", sequence: 1 }
	store.append(fromEvents, { ...created, inspectionId: "events", timestamp: started } as SiteEvent)
	const runtime = { resource: "repository" as const, id: "repository", durationMs: 60_000, upperBoundUsd: 0.01 }
	const usageAsOf = new Date(Date.now() - 60_000).toISOString()
	store.spend.record(fromUsage, {
		runtimes: [{ ...runtime, deleted: false }],
		modelCostUsd: 3,
		modelReservedUsd: 0,
		usageAsOf,
	})

	// settle after the restart at $1 an hour, and keep the full reservation of the row that measured nothing
	store.interrupt()
	const before = Date.now() + 2000
	const hourly = (durationMs: number): number => durationMs / 3_600_000
	store.spend.settleEndedInspections({ estimateMaxCost: hourly, settledAt: before })
	store.admission.closeInterrupted(before)

	// price the sandbox to the settlement, add the model usage and charge the full reservation only without events
	const settled = (id: string): number =>
		store.database.query<{ settled: number }, [string]>("SELECT settled FROM admissions WHERE id=?").get(id)?.settled ??
		0
	assert.ok(Math.abs(settled(fromEvents) - hourly(42_000) * 1e6) < 1000, String(settled(fromEvents)))
	assert.ok(Math.abs(settled(fromUsage) - (3 + hourly(122_000)) * 1e6) < 1000, String(settled(fromUsage)))
	assert.equal(settled(unmeasured), 25e6)
	store.database.close()
})

// give the recorded upgrade one Patch with the mailbox and return the report and its digest
async function toReportWithPatch(
	mailbox: string,
): Promise<{ output: Awaited<ReturnType<typeof replay.inspect>>; digest: string }> {
	const output = await replay.inspect(replayRepositoryUrl, () => {})
	const upgrade = output.report.upgrades[0]
	const patch = upgrade?.patches.find((item) => item.role === "upgrade")
	assert.ok(upgrade && patch)

	// replace the Patch with the mailbox under its own digest
	const digest = createHash("sha256").update(mailbox).digest("hex")
	upgrade.patches = [{ ...patch, id: digest, digest, mailbox, prerequisite: undefined }]
	return { output, digest }
}

test("a large Patch is stored once as a file and served by streaming with the same bytes and digest", async () => {
	const folder = mkdtempSync(join(tmpdir(), "health-code-patches-"))
	const store = new InspectionStore(join(folder, "inspections.sqlite"))
	try {
		// publish a 2 MiB Patch
		const { output, digest } = await toReportWithPatch(`From widget\n${"x".repeat(2 * 1024 * 1024)}`)
		const first = store.enqueue(replayRepositoryUrl)
		store.finish(first, publishReport(output, "MIT"))

		// check that the bytes live in a file under the data folder and not in SQLite
		const path = join(folder, "patches", `${digest}.patch`)
		const rows = store.database.query("SELECT 1 FROM patches WHERE digest=?").all(digest)
		assert.equal(rows.length, 0)
		assert.ok(existsSync(path))
		assert.equal((store.patches.read(digest) as Blob & { name?: string }).name, path)

		// check that the source report leaves the mailbox to the file, and a reuse reads it back
		const source = store.database
			.query<{ payload: string }, [string]>("SELECT payload FROM source_reports WHERE id=?")
			.get(first)
		assert.ok(source && source.payload.length < 1024 * 1024)
		assert.equal(store.patches.readText(digest)?.length, 2 * 1024 * 1024 + "From widget\n".length)

		// check that the download streams the same bytes
		const response = await site(store).request(`/patches/${digest}.patch`)
		assert.equal(response.status, 200)
		const served = new Uint8Array(await response.arrayBuffer())
		assert.equal(createHash("sha256").update(served).digest("hex"), digest)

		// check that a second report with the digest keeps the stored file, and a mismatched mailbox is rejected
		const { ino } = statSync(path)
		const second = store.enqueue(replayRepositoryUrl)
		store.finish(second, publishReport(output, "MIT"))
		assert.equal(statSync(path).ino, ino)

		// reject a report whose Patch bytes differ from its digest
		const swapped = publishReport(output, "MIT")
		swapped.blobs.set(digest, "From swapped")

		// keep the stored file after the rejection
		assert.throws(() => store.finish(store.enqueue(replayRepositoryUrl), swapped), /Patch verification failed/)
		assert.equal(statSync(path).ino, ino)
	} finally {
		store.database.close()
		rmSync(folder, { recursive: true, force: true })
	}
})

test("a Patch past the size limit is left unpublished with its reason and its download is not found", async () => {
	const store = new InspectionStore(":memory:")
	try {
		// publish a Patch one byte past the limit
		const { output, digest } = await toReportWithPatch(`From widget\n${"x".repeat(maxPatchBytes)}`)
		const publication = publishReport(output, "MIT")
		assert.equal(publication.blobs.size, 0)
		assert.deepEqual(publication.card.upgrades[0]?.patches, [])
		const id = store.enqueue(replayRepositoryUrl)
		store.finish(id, publication)

		// check that the page says why and the download is not found
		const app = site(store)
		const html = await (await app.request(`/r/${id}`)).text()
		assert.ok(html.includes("The tested patch is larger than 64 MiB, so the health inspector did not publish it."))
		assert.equal((await app.request(`/patches/${digest}.patch`)).status, 404)
	} finally {
		store.database.close()
	}
})

test("a crash settles at the larger of the recorded usage and the sandbox events, with the recorded reservation", () => {
	const store = new InspectionStore(":memory:")
	const id = store.admission.admit({
		key: "crash",
		head: { repositoryId: "1", sizeKiB: 1, revision: "a".repeat(40) },
		limits: toLaunchLimits({ HEALTH_CODE_MAX_COST_USD: "25", HEALTH_CODE_DAILY_COST_USD: "100" }),
		identity: { visitor: "crash", network: "crash" },
		now: Date.now(),
		enqueue: () => store.enqueue(replayRepositoryUrl),
	}).id
	store.claim()

	// record $2 of model cost, a $1 call still reserved and a deleted repository sandbox of $0.50
	const runtime = { resource: "repository" as const, id: "repository", durationMs: 60_000, upperBoundUsd: 0.5 }
	store.spend.record(id, {
		runtimes: [{ ...runtime, deleted: true }],
		modelCostUsd: 2,
		modelReservedUsd: 1,
		usageAsOf: new Date(Date.now() - 60_000).toISOString(),
	})

	// start a replacement runtime 30 seconds ago, after the last recorded usage
	const event = { version: 2, type: "sandbox.event", inspectionId: "crash" }
	const started = new Date(Date.now() - 30_000).toISOString()
	store.append(id, {
		...event,
		sandboxId: "repository",
		action: "created",
		sequence: 1,
		timestamp: started,
	} as SiteEvent)
	store.append(id, {
		...event,
		sandboxId: "replacement",
		action: "created",
		sequence: 2,
		timestamp: started,
	} as SiteEvent)

	// settle after the restart at $1 an hour
	store.interrupt()
	const before = Date.now() + 2000
	const hourly = (durationMs: number): number => durationMs / 3_600_000
	store.spend.settleEndedInspections({ estimateMaxCost: hourly, settledAt: before })

	// count the model cost, the reservation, the recorded runtime and the replacement priced to the settlement
	const settled =
		store.database.query<{ settled: number }, [string]>("SELECT settled FROM admissions WHERE id=?").get(id)?.settled ??
		0
	assert.ok(Math.abs(settled - (2 + 1 + 0.5 + hourly(32_000)) * 1e6) < 1000, String(settled))
	store.database.close()
})

test("a runtime the recorded usage left open is priced to its recorded deletion, not to the settlement", () => {
	const store = new InspectionStore(":memory:")
	const id = store.admission.admit({
		key: "deleted",
		head: { repositoryId: "1", sizeKiB: 1, revision: "a".repeat(40) },
		limits: toLaunchLimits({ HEALTH_CODE_MAX_COST_USD: "25", HEALTH_CODE_DAILY_COST_USD: "100" }),
		identity: { visitor: "deleted", network: "deleted" },
		now: Date.now(),
		enqueue: () => store.enqueue(replayRepositoryUrl),
	}).id
	store.claim()

	// record an open minute-long runtime two hours before settlement, and its deletion a minute later
	const before = Date.now()
	const runtime = { resource: "repository" as const, id: "repository", durationMs: 60_000, upperBoundUsd: 0 }
	store.spend.record(id, {
		runtimes: [{ ...runtime, deleted: false }],
		modelCostUsd: 0,
		modelReservedUsd: 0,
		usageAsOf: new Date(before - 120 * 60_000).toISOString(),
	})
	store.append(id, {
		version: 2,
		type: "sandbox.event",
		inspectionId: "deleted",
		sandboxId: "repository",
		action: "deleted",
		sequence: 1,
		timestamp: new Date(before - 119 * 60_000).toISOString(),
	} as SiteEvent)

	// check that settlement at $1 an hour prices two minutes, not two hours
	store.interrupt()
	const hourly = (durationMs: number): number => durationMs / 3_600_000
	store.spend.settleEndedInspections({ estimateMaxCost: hourly, settledAt: before + 2000 })

	// read the settled microdollars
	const settled =
		store.database.query<{ settled: number }, [string]>("SELECT settled FROM admissions WHERE id=?").get(id)?.settled ??
		0
	assert.ok(Math.abs(settled - hourly(120_000) * 1e6) < 1000, String(settled))
	store.database.close()
})

test("the sweep reads only recently finished Inspections through an index", () => {
	const store = new InspectionStore(":memory:")
	const insert = store.database.query(
		"INSERT INTO inspections(id,repositoryUrl,state,libraryId,updated) VALUES(?,?,?,?,datetime('now',?))",
	)
	insert.run("recent", replayRepositoryUrl, "complete", "library-recent", "-1 minutes")
	insert.run("running", replayRepositoryUrl, "running", "library-running", "-1 minutes")
	insert.run("old", replayRepositoryUrl, "failed", "library-old", "-3 hours")

	// record the statement the sweep sends
	const statements: string[] = []
	const query = store.database.query.bind(store.database)
	store.database.query = ((sql: string) => {
		statements.push(sql)
		return query(sql)
	}) as typeof store.database.query

	// check that a finished Inspection past the cutoff and a running one are left out
	const cutoff = Date.now() - 60 * 60 * 1000
	assert.deepEqual([...store.finishedLibraryIds(cutoff)], ["library-recent"])

	// check that the statement searches the index instead of scanning every report
	const plan = query<{ detail: string }, [number]>(`EXPLAIN QUERY PLAN ${statements.at(-1)}`).all(cutoff / 1000)
	assert.match(plan.map((row) => row.detail).join("\n"), /USING INDEX recent_runtimes/)
	store.database.close()
})
