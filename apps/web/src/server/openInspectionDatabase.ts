import { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { migrateAdmissions } from "./recordAdmissions.ts"

/**
 * Opens the Inspection database with concurrent readers, backs up an older persisted schema and migrates it to the
 * current version.
 */
export function openInspectionDatabase(path: string): Database {
	// open the database with concurrent readers enabled
	const database = new Database(path, { create: true, strict: true })
	database.run("PRAGMA journal_mode=WAL")
	const schemaVersion = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version

	// capture committed pages and WAL contents before upgrading a persisted schema
	if ((schemaVersion === 1 || schemaVersion === 2) && path !== ":memory:") {
		database.query("VACUUM INTO ?").run(`${path}.v${schemaVersion}.${randomUUID()}.backup`)
	}

	// create the queue, event log and patch store in one transaction
	if (schemaVersion === 0) {
		database.transaction(() =>
			database.exec(`
   CREATE TABLE inspections(id TEXT PRIMARY KEY, repositoryUrl TEXT NOT NULL, state TEXT NOT NULL, message TEXT, report TEXT, libraryId TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP, updated TEXT DEFAULT CURRENT_TIMESTAMP);
   CREATE INDEX queued_inspections ON inspections(state);
   CREATE TABLE events(id TEXT NOT NULL,sequence INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(id,sequence));
   CREATE TABLE patches(digest TEXT PRIMARY KEY,bytes BLOB NOT NULL);
   PRAGMA user_version=1;
  `),
		)()
	} else if (schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) {
		throw new Error("Unsupported inspection database version")
	}

	// add storage for the original library report
	if (schemaVersion === 0 || schemaVersion === 1) {
		database.transaction(() =>
			database.exec("CREATE TABLE source_reports(id TEXT PRIMARY KEY,payload TEXT NOT NULL); PRAGMA user_version=2"),
		)()
	}
	if (schemaVersion !== 3) {
		migrateAdmissions(database)
	}

	// keep each submitted choice and the license recorded before the Inspection starts
	database.exec("CREATE TABLE IF NOT EXISTS inspection_choices(id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
	database.exec("CREATE TABLE IF NOT EXISTS inspected_licenses(id TEXT PRIMARY KEY, license TEXT NOT NULL)")

	// find the recently changed Inspections that hold a runtime without scanning every report
	database.exec("CREATE INDEX IF NOT EXISTS recent_runtimes ON inspections(updated) WHERE libraryId IS NOT NULL")

	// drop the GitHub read tables an older schema kept here
	database.exec(
		"DROP TABLE IF EXISTS github_reads; DROP TABLE IF EXISTS github_read_bodies; DROP TABLE IF EXISTS github_read_uses",
	)
	return database
}
