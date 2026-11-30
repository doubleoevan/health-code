import type { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

// the largest Patch kept in SQLite. a larger one is a file in the data folder, read back as a stream
const maxDatabasePatchBytes = 1024 * 1024

/**
 * Keeps published Patches by SHA-256: small ones in SQLite and large ones as files beside the database, each written
 * once and never replaced.
 */
export class PatchStore {
	// the folder beside the database that holds large Patches. an in-memory database keeps them in SQLite
	private readonly patchFolder: string | undefined
	constructor(
		private readonly database: Database,
		path: string,
	) {
		this.patchFolder = path === ":memory:" ? undefined : join(dirname(path), "patches")
	}

	/**
	 * Verifies each Patch against its digest and writes the large ones to their files. It returns the small ones'
	 * bytes for `insert`.
	 */
	writeFiles(mailboxes: Map<string, string>): Map<string, Buffer> {
		// write each large Patch to its file and keep the small ones' bytes
		const databasePatches = new Map<string, Buffer>()
		for (const [digest, mailbox] of mailboxes) {
			const bytes = this.writeFile(digest, mailbox)

			// keep the bytes of a Patch small enough for SQLite
			if (bytes) {
				databasePatches.set(digest, bytes)
			}
		}
		return databasePatches
	}

	// store the small Patches inside the caller's transaction, keeping any digest already stored
	insert(databasePatches: Map<string, Buffer>): void {
		for (const [digest, bytes] of databasePatches) {
			this.database.query("INSERT INTO patches VALUES(?,?) ON CONFLICT DO NOTHING").run(digest, bytes)
		}
	}

	/**
	 * Returns the exact bytes for a verified patch digest, from SQLite or as a file read when served.
	 */
	read(digest: string): Blob | null {
		const row = this.readRow(digest)
		if (row) {
			return new Blob([row.bytes])
		}

		// read a large Patch from its file
		const path = this.toPatchPath(digest)
		return path && existsSync(path) ? Bun.file(path) : null
	}

	/**
	 * Returns a stored Patch's text for a reused upgrade, or null when neither SQLite nor its file holds it.
	 */
	readText(digest: string): string | null {
		const row = this.readRow(digest)
		const path = this.toPatchPath(digest)
		if (row) {
			return Buffer.from(row.bytes).toString("utf8")
		}
		return path && existsSync(path) ? readFileSync(path, "utf8") : null
	}

	/**
	 * Serializes a source report without the mailboxes kept as files, which `readText` restores on reuse.
	 */
	toStoredReport(report: unknown, databasePatches: Map<string, Buffer>): string {
		return JSON.stringify(report, (_key, value) =>
			typeof value?.mailbox === "string" && typeof value.digest === "string" && !databasePatches.has(value.digest)
				? { ...value, mailbox: "" }
				: value,
		)
	}

	// verify a Patch against its digest, and write a large one to its file once. return a small one's bytes for SQLite
	private writeFile(digest: string, mailbox: string): Buffer | undefined {
		if (createHash("sha256").update(mailbox, "utf8").digest("hex") !== digest) {
			throw new Error("Patch verification failed")
		}
		const path = this.toPatchPath(digest)
		if (!path || Buffer.byteLength(mailbox, "utf8") <= maxDatabasePatchBytes) {
			return Buffer.from(mailbox, "utf8")
		}

		// write beside the file and link it into place, which fails instead of replacing an existing digest
		mkdirSync(dirname(path), { recursive: true })
		const partialPath = `${path}.${randomUUID()}.partial`
		writeFileSync(partialPath, mailbox, { encoding: "utf8", flag: "wx" })
		try {
			linkSync(partialPath, path)
		} catch (error) {
			// keep the Patch already stored under this digest
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error
			}
		} finally {
			rmSync(partialPath, { force: true })
		}
		return undefined
	}

	// read a small Patch's row from SQLite
	private readRow(digest: string): { bytes: Uint8Array<ArrayBuffer> } | null {
		return this.database
			.query<{ bytes: Uint8Array<ArrayBuffer> }, [string]>("SELECT bytes FROM patches WHERE digest=?")
			.get(digest)
	}

	private toPatchPath(digest: string): string | undefined {
		return this.patchFolder && /^[0-9a-f]{64}$/.test(digest) ? join(this.patchFolder, `${digest}.patch`) : undefined
	}
}
