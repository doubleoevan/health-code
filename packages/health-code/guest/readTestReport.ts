import { existsSync, readFileSync, statSync } from "node:fs"
import { isAbsolute, relative } from "node:path"
import { XMLParser } from "fast-xml-parser"
import type { TestFailure } from "../src/contracts.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { limitSettings } from "../src/limitSettings.ts"
import { decodeXmlText, jsonCaseName, xmlCaseName } from "../src/patches/testCaseName.ts"
import { readText, workspaceDirectories } from "./readProjectFiles.ts"
import type { ResolvedTestCommand, TestRunner } from "./resolveTestCommand.ts"

export const reportPath = ".health-code/test-results"

// the capture filesystem every report of a protected run shares, and the largest report read
export const testCaptureBytes = limitSettings.workspaceReportSize.ceiling

// the bundle uploaded next to the project tool
const nodeReporter = "/opt/health-code/nodeTestReporter.mjs"

/**
 * Adds the JSON reporter to Node's test runner through its environment.
 */
export function reporterEnvironment(command: ResolvedTestCommand, path = reportPath): NodeJS.ProcessEnv {
	if (command.kind !== "runner" || command.runner !== "node") {
		return {}
	}

	// keep the readable output beside the structured report
	const options = [
		"--test-reporter=spec",
		"--test-reporter-destination=stdout",
		`--test-reporter=${nodeReporter}`,
		`--test-reporter-destination=${path}`,
	]
	return { NODE_OPTIONS: [process.env.NODE_OPTIONS, ...options].filter(Boolean).join(" ") }
}

/**
 * Chooses the runner's machine-readable reporter arguments. Node's runner takes its reporter from the environment.
 */
export function reporterArguments(command: ResolvedTestCommand, path = reportPath): string[] {
	if (command.kind !== "runner") {
		return []
	}
	const reporters: Record<TestRunner, string[]> = {
		bun: ["--reporter=junit", `--reporter-outfile=${path}`],
		jest: ["--json", `--outputFile=${path}`, "--runInBand"],
		vitest: ["--run", "--reporter=json", `--outputFile=${path}`],
		node: [],
	}
	return reporters[command.runner]
}

type Suite = {
	name?: string
	status?: string
	message?: string
	assertionResults?: { status: string; fullName: string; title?: string; ancestorTitles?: string[] }[]
}
type XmlSuite = { name?: string; file?: string; testcase?: XmlCase[]; testsuite?: XmlSuite[]; errors?: string }
type XmlCase = { name?: string; classname?: string; file?: string; failure?: unknown; error?: unknown }

function fileName(path: string): string {
	return isAbsolute(path) ? relative(process.cwd(), path) : path
}

// use structured identities when matching protected test cases
function reportedXmlName(item: XmlCase, structured: boolean): string {
	return structured && item.name
		? xmlCaseName(item.name, item.classname)
		: decodeXmlText([item.classname, item.name].filter(Boolean).join(" "))
}
function xmlFailures(suites: XmlSuite[], structured: boolean): TestFailure[] {
	// collect failures recursively from nested xml suites
	const failures: TestFailure[] = []
	for (const suite of suites) {
		failures.push(...xmlFailures(suite.testsuite ?? [], structured))
		const cases = suite.testcase ?? []
		if (!cases.length && Number(suite.errors) > 0) {
			failures.push({ workspace: ".", file: fileName(suite.file ?? suite.name ?? "unknown") })
		}

		// retain the reported file for each failing case
		for (const item of cases) {
			if (item.failure !== undefined || item.error !== undefined) {
				failures.push({
					workspace: ".",
					file: fileName(item.file ?? suite.file ?? suite.name ?? "unknown"),
					name: reportedXmlName(item, structured),
				})
			}
		}
	}
	return failures
}
export function readTestReport(
	command: ResolvedTestCommand,
	protectedReport = false,
): {
	complete: boolean
	granularity: "case" | "exit"
	failures: TestFailure[]
} {
	// use exit status for scripts without structured reporters. workspace runs leave one merged JSON report
	if (command.kind === "exit") {
		return { complete: true, granularity: "exit", failures: [] }
	}
	const path = protectedReport ? "/inspection-report" : reportPath
	if (!existsSync(path) || statSync(path).size > testCaptureBytes) {
		return { complete: false, granularity: "case", failures: [] }
	}

	// parse the bounded report using its detected format
	const text = protectedReport ? readFileSync(path, "utf8") : readText(path, testCaptureBytes)
	if (text.trimStart().startsWith("<")) {
		if (/<!DOCTYPE/i.test(text)) {
			throw new Error(guestFailureReasons.unsupportedReportDeclaration)
		}
		const xml = new XMLParser({
			ignoreAttributes: false,
			attributeNamePrefix: "",
			processEntities: false,
			isArray: (name) => name === "testsuite" || name === "testcase",
		}).parse(text)

		// require a suite list before accepting xml results
		const suites = xml.testsuites?.testsuite ?? xml.testsuite
		if (!Array.isArray(suites)) {
			throw new Error(guestFailureReasons.invalidTestReport)
		}
		return { complete: true, granularity: "case", failures: scopeFailures(xmlFailures(suites, protectedReport)) }
	}
	return { complete: true, granularity: "case", failures: scopeFailures(jsonFailures(text, protectedReport)) }
}

// extract case and suite failures from the json reporter
function jsonFailures(text: string, structured: boolean): TestFailure[] {
	const json = JSON.parse(text)
	if (!Array.isArray(json.testResults)) {
		throw new Error(guestFailureReasons.invalidTestReport)
	}
	const failures: TestFailure[] = []
	for (const suite of json.testResults as Suite[]) {
		// group failing assertions by their originating file
		const file = fileName(suite.name ?? "unknown")
		const failed = (suite.assertionResults ?? []).filter((test) => test.status === "failed")
		for (const test of failed) {
			failures.push({ workspace: ".", file, name: structured ? jsonCaseName(test) : test.fullName })
		}

		// retain suite-level failures without individual case results
		if (!failed.length && suite.status === "failed") {
			failures.push({ workspace: ".", file })
		}
	}
	return failures
}

function scopeFailures(failures: TestFailure[]): TestFailure[] {
	if (!failures.length) {
		return failures
	}

	// attribute each failed file to its owning workspace
	const workspaces = workspaceDirectories()
	return failures.map((failure) => {
		const workspace = workspaces.find((dir) => failure.file.startsWith(`${dir}/`))
		return workspace ? { ...failure, workspace, file: relative(workspace, failure.file) } : failure
	})
}
