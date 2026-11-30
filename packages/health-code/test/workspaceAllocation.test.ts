import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { testCaptureBytes } from "../guest/readTestReport.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { limitSettings } from "../src/limitSettings.ts"
import { createMonorepo, type Monorepo, readMergedReport } from "./createMonorepo.ts"

// a Vitest that records its arguments and writes one passing case, padded by the bytes a workspace's pad file names
const fakeVitest = `#!/bin/sh
for arg in "$@"; do
	case "$arg" in --outputFile=*) out="\${arg#--outputFile=}" ;; esac
done
printf '%s\\n' "$@" > vitest-args
printf '{"numTotalTests":1,"numPassedTests":1,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0,"testResults":[{"name":"%s/a.test.ts","status":"passed","message":"","assertionResults":[{"status":"passed","title":"adds","ancestorTitles":[],"fullName":"adds"}]}]}' "$PWD" > "$out"
if [ -f pad ]; then head -c "$(cat pad)" /dev/zero | tr '\\0' ' ' >> "$out"; fi
`

// give each named workspace a Vitest test script
function writeVitestWorkspaces(monorepo: Monorepo, names: string[]): void {
	monorepo.write("node_modules/.bin/vitest", fakeVitest, 0o755)
	for (const name of names) {
		monorepo.write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: "vitest" } }))
	}
}

test("each parallel Vitest workspace gets its portion of the vCPUs as its worker cap", () => {
	const monorepo = createMonorepo()
	try {
		writeVitestWorkspaces(monorepo, ["alpha", "beta"])
		assert.equal(monorepo.guest("tests").status, 0)

		// cap each run's workers so the two runs together stay near the vCPU count
		const workerCount = Math.max(1, Math.floor(availableParallelism() / Math.min(availableParallelism(), 2)))
		for (const name of ["alpha", "beta"]) {
			const args = readFileSync(join(monorepo.directory, `packages/${name}/vitest-args`), "utf8").split("\n")
			assert.ok(args.includes(`--maxWorkers=${workerCount}`), args.join(" "))
		}
		assert.deepEqual(
			readMergedReport(monorepo.directory).cases.map(({ file }) => file),
			["packages/alpha/a.test.ts", "packages/beta/a.test.ts"],
		)
	} finally {
		rmSync(monorepo.directory, { recursive: true, force: true })
	}
})

test("a workspace report past the workspace report limit names the setting and the option", { timeout: 60_000 }, () => {
	const monorepo = createMonorepo()
	try {
		// pad one report past the 64 MiB default
		const names = ["alpha", "beta", "gamma", "delta"]
		writeVitestWorkspaces(monorepo, names)
		monorepo.write("packages/beta/pad", String(limitSettings.workspaceReportSize.defaultValue))

		// print the fixed reason last, naming the setting and the option, and leave the merged report empty
		const run = monorepo.guest("tests")
		assert.equal(run.status, 1)
		assert.equal(run.stderr.trim().split("\n").at(-1), guestFailureReasons.workspaceReportSizeLimit)
		assert.equal(
			guestFailureReasons.workspaceReportSizeLimit,
			"A workspace test report exceeds its size limit. Raise HEALTH_CODE_WORKSPACE_REPORT_MIB or limits.maxWorkspaceReportBytes to give it more.",
		)
		assert.equal(readFileSync(join(monorepo.directory, ".health-code/test-results"), "utf8"), "")
	} finally {
		rmSync(monorepo.directory, { recursive: true, force: true })
	}
})

test("a raised workspace report limit accepts a larger report and runs fewer workspaces at once", {
	timeout: 60_000,
}, () => {
	const monorepo = createMonorepo()
	try {
		// pad one report past the 64 MiB default
		const names = ["alpha", "beta", "gamma", "delta"]
		writeVitestWorkspaces(monorepo, names)
		monorepo.write("packages/beta/pad", String(limitSettings.workspaceReportSize.defaultValue))

		// pass the tests with the limit raised to 128 MiB
		const run = monorepo.guest("tests", `--workspace-report-bytes=${128 * 1024 * 1024}`)
		assert.equal(run.status, 0, run.stderr)

		// run two at once, the reports the 256 MiB capture filesystem holds, and give each half the vCPUs
		const concurrentWorkspaceCount = Math.min(availableParallelism(), testCaptureBytes / (128 * 1024 * 1024))
		const workerCount = Math.max(1, Math.floor(availableParallelism() / concurrentWorkspaceCount))

		// find that worker cap in every workspace's Vitest arguments
		for (const name of names) {
			const args = readFileSync(join(monorepo.directory, `packages/${name}/vitest-args`), "utf8").split("\n")
			assert.ok(args.includes(`--maxWorkers=${workerCount}`), args.join(" "))
		}
	} finally {
		rmSync(monorepo.directory, { recursive: true, force: true })
	}
})

test("a test script piped into tee still runs its pretest and posttest scripts", () => {
	const monorepo = createMonorepo()
	try {
		// prepare a fixture in pretest that the runner needs, and record posttest
		writeVitestWorkspaces(monorepo, [])
		const scripts = { pretest: "touch prepared", test: "vitest run | tee test.log", posttest: "touch cleaned" }
		monorepo.write("package.json", JSON.stringify({ name: "piped", scripts }))
		monorepo.write("node_modules/.bin/vitest", `[ -f prepared ] || exit 9\n${fakeVitest}`, 0o755)

		// pass only when pretest ran first, and find the posttest mark
		assert.equal(monorepo.guest("tests").status, 0)
		assert.ok(readFileSync(join(monorepo.directory, "cleaned")))
	} finally {
		rmSync(monorepo.directory, { recursive: true, force: true })
	}
})
