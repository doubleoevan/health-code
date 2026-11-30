import { mkdir, readdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

// a record's process ID: a positive whole number of up to ten digits
const processIdPattern = /^[1-9]\d{0,9}$/

// one record file in an owner folder and the runtime it names
type OwnerRecord = { runtimeName: string; file: string }

/**
 * Lists the records in the folder whose process has exited, with the runtime each one names.
 */
export async function readExitedRecords(
	folder: string,
	isRuntimeName: (name: string) => boolean,
): Promise<OwnerRecord[]> {
	// create the owner folder, then keep each record whose process has exited
	await mkdir(folder, { recursive: true, mode: 0o700 })
	const exitedRecords: OwnerRecord[] = []
	for (const entry of await readdir(folder, { withFileTypes: true })) {
		// read only regular files named for a process ID and a runtime, and probe the process ID last
		const [processIdText = "", runtimeName = "", ...extra] = entry.name.split(".")
		const isRecord =
			entry.isFile() && !extra.length && processIdPattern.test(processIdText) && isRuntimeName(runtimeName)

		// keep the record when its process has exited
		if (isRecord && hasProcessExited(Number(processIdText))) {
			exitedRecords.push({ runtimeName, file: entry.name })
		}
	}
	return exitedRecords
}

/**
 * Names the record of a runtime this process owns: its process ID and the runtime's name.
 */
export function toOwnerRecordPath({ folder, runtimeName }: { folder: string; runtimeName: string }): string {
	return join(folder, `${process.pid}.${runtimeName}`)
}

/**
 * Writes the empty record of a runtime this process owns, and fails when the record exists.
 */
export async function writeOwnerRecord(recordPath: string): Promise<void> {
	await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 })
	await writeFile(recordPath, "", { mode: 0o600, flag: "wx" })
}

// report whether a local process has exited
function hasProcessExited(processId: number): boolean {
	try {
		process.kill(processId, 0)
		return false
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH"
	}
}
