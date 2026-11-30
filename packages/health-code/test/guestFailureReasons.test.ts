import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { toGuestFailureReason } from "../src/checks/toGuestFailureReason.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { type InspectionReport, inspectRepository } from "../src/index.ts"
import { fixtureCommit, fixtureUrl } from "./providerContract.ts"
import { base, provider } from "./replayProjectChecks.ts"

// fail detection with stderr from the Guest, as a repository's broken package.json would
function inspectWithDetectionError(stderr: string, mode?: "listUpgrades"): Promise<InspectionReport> {
	return inspectRepository({
		repositoryUrl: fixtureUrl,
		revision: fixtureCommit,
		...(mode && { mode }),
		sandboxProvider: provider([{ argv: [...base, "detect"], result: { stdout: "", stderr, exitCode: 1 } }]),
	})
}

const fileText = '{ "name": "private-app", "scripts": { "test": "vitest" }, }'
const parseError = `SyntaxError: JSON Parse error: Unexpected token '}' in ${fileText}`

test("repository text in a Guest failure reaches only the log detail", async () => {
	for (const mode of [undefined, "listUpgrades"] as const) {
		const report = await inspectWithDetectionError(parseError, mode)
		assert.equal(report.stoppedReason, "A project command failed. Its output is in the log. Last step: detect.")

		// keep the file text in the detail event and out of every other field
		const details = report.timeline.filter((event) => event.type === "detail")
		assert.ok(details.some((event) => event.text.includes("private-app")))
		const withoutDetails = { ...report, timeline: report.timeline.filter((event) => event.type !== "detail") }
		assert.doesNotMatch(JSON.stringify(withoutDetails), /private-app/)
	}
})

test("a fixed Guest reason is shown as written", async () => {
	const report = await inspectWithDetectionError("Project file exceeds limits\n")
	assert.equal(report.stoppedReason, "Project file exceeds limits Last step: detect.")
})

test("every fixed reason the project command bundle throws comes from the shared set", () => {
	const files = listBundledFiles(fileURLToPath(new URL("../guest/project.ts", import.meta.url)))
	assert.ok(files.some((file) => file.endsWith("/guest/collectTestInventory.ts")))
	assert.ok(files.some((file) => file.endsWith("/src/upgrades/readBoundedJson.ts")))

	// throw every fixed reason in the bundle from the shared constants
	for (const file of files) {
		for (const match of readFileSync(file, "utf8").matchAll(literalError)) {
			const reason = match[1] ?? match[2] ?? ""
			assert.fail(`${file} throws "${reason}". Throw a guestFailureReasons or detectionReasons constant.`)
		}
	}

	// show every shared constant as written
	for (const reason of Object.values(guestFailureReasons)) {
		assert.equal(toGuestFailureReason(`${reason}\n`), reason)
	}
})

// the type-only imports, which the bundle drops, and the relative value imports it follows
const typeImport = /^import type\b/
const relativeImport = /^import\b[\s\S]*?\sfrom\s+"(\.{1,2}\/[^"]+)"/gm

// an error built from one string literal, or from a template literal without an interpolation
const literalError = /new \w*Error\(\s*(?:"([^"]+)"|`([^`$]+)`)\s*,?\s*\)/g

// list every source file the entry bundles
function listBundledFiles(entry: string): string[] {
	const files = new Set<string>()
	const visit = (file: string): void => {
		if (files.has(file)) {
			return
		}
		files.add(file)

		// follow the value imports between source files
		const text = readFileSync(file, "utf8")
		for (const match of text.matchAll(relativeImport)) {
			if (!typeImport.test(match[0])) {
				visit(resolve(dirname(file), match[1] ?? ""))
			}
		}
	}

	// walk from the entry
	visit(entry)
	return [...files]
}
