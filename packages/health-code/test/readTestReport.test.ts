import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readTestReport, reportPath } from "../guest/readTestReport.ts"

test("a project test report past the 16 MiB file limit is still read up to the report limit", () => {
	// write a 17 MiB Jest report inside a temporary project
	const project = mkdtempSync(join(tmpdir(), "health-code-report-"))
	const previous = process.cwd()
	try {
		process.chdir(project)
		mkdirSync(reportPath.split("/")[0] ?? "", { recursive: true })
		writeFileSync(reportPath, `{"testResults":[]}${" ".repeat(17 * 1024 * 1024)}`)

		// read it as complete case-level evidence
		const report = readTestReport({ kind: "runner", runner: "jest", command: "jest", npmScriptDepth: 0 })
		assert.deepEqual([report.complete, report.granularity], [true, "case"])
	} finally {
		process.chdir(previous)
		rmSync(project, { recursive: true, force: true })
	}
})
