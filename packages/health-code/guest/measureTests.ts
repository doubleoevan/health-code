import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { TestInventory } from "../src/contracts.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { toInventory } from "./collectTestInventory.ts"
import { testCaptureBytes } from "./readTestReport.ts"
import { spawnTests } from "./runTestScripts.ts"

export function writeInventoryPages(directory: string, inventory: TestInventory): void {
	mkdirSync(directory)

	// write fixed-size inventory pages with file metadata on the first page
	for (let offset = 0; offset <= inventory.cases.length; offset += 100) {
		const page = {
			cases: inventory.cases.slice(offset, offset + 100).map(({ file, name, status }) => [file, name, status]),
			...(offset === 0
				? {
						discoveredFiles: inventory.discoveredFiles,
						testFileErrors: inventory.testFileErrors.map(({ file, reason }) => JSON.stringify([file, reason])).sort(),
					}
				: {}),
		}
		writeFileSync(join(directory, offset + ".json"), JSON.stringify(page), { flag: "wx", mode: 0o444 })
	}
}

/**
 * Runs tests and captures their reporter output on a size-limited filesystem.
 */
export async function measureTests(directory: string, argv: string[]): Promise<number> {
	// require the supervisor's capture directory and a test command
	if (!argv[0] || !/^\/var\/lib\/health-code\/tests-[a-f0-9-]{36}$/.test(directory)) {
		throw new Error(guestFailureReasons.invalidTestCapture)
	}

	// mount a size-limited filesystem for reporter output, which the workspace reports of one run share
	mkdirSync(directory, { mode: 0o700 })
	const raw = join(directory, "raw")
	mkdirSync(raw)
	execFileSync("/usr/bin/mount", ["-t", "tmpfs", "-o", `size=${testCaptureBytes},nosuid,nodev,noexec`, "tmpfs", raw])
	try {
		// create the report folder the test command mounts, with room for one report per workspace beside the report.
		// the sticky bit keeps repository code from replacing this process's report with a link
		const reportFolder = join(raw, "report")
		mkdirSync(reportFolder)
		chmodSync(reportFolder, 0o1777)
		const report = join(reportFolder, "report")
		writeFileSync(report, "", { flag: "wx" })
		chmodSync(report, 0o666)

		// keep a bounded tail of stderr and drop stdout. no output size can then stop the capture
		const execution = await spawnTests({ argv, stdout: "ignore", maxStderrBytes: testCaptureBytes })
		if (execution.status === null) {
			throw new Error(guestFailureReasons.testProcessUnfinished)
		}
		if (execution.status !== 0) {
			process.stderr.write(execution.stderr.slice(-60000))
		}

		// capture an empty inventory and keep the status of a runner without a report
		if (!statSync(report).size) {
			writeInventoryPages(join(directory, "inventory"), {
				counts: { passed: 0, failed: 0, skipped: 0, todo: 0 },
				cases: [],
				discoveredFiles: [],
				testFileErrors: [],
			})
			writeFileSync(join(directory, "report"), "")
			return execution.status
		}

		// reconcile the report with the runner's terminal evidence
		const text = readFileSync(report, "utf8")
		const inventory = toInventory({ text, stderr: execution.stderr, root: "/project" })
		writeInventoryPages(join(directory, "inventory"), inventory)
		copyFileSync(report, join(directory, "report"))

		// return captured totals and unmount temporary storage
		console.log(JSON.stringify({ counts: inventory.counts, testFileErrors: inventory.testFileErrors }))
		return execution.status
	} finally {
		execFileSync("/usr/bin/umount", ["--", raw])
	}
}
