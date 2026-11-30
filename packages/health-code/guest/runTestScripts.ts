import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { isAbsolute, join, posix } from "node:path"
import type { Readable } from "node:stream"
import type { TestCase, TestInventory } from "../src/contracts.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { toInventory } from "./collectTestInventory.ts"
import { detectPackageManager, readToolName } from "./detectProject.ts"
import { readManifest, workspaceDirectories } from "./readProjectFiles.ts"
import { reporterArguments, reporterEnvironment, testCaptureBytes } from "./readTestReport.ts"
import { type ResolvedTestCommand, resolveTestCommand } from "./resolveTestCommand.ts"

// one workspace and the runner its own test script names
export type WorkspaceTest = { directory: string; command: Extract<ResolvedTestCommand, { kind: "runner" }> }

// the case shape Jest and Vitest write, which every report reader accepts
type JsonAssertion = { status: TestCase["status"]; title: string; ancestorTitles: string[]; fullName: string }
type JsonSuite = { name: string; status: "passed" | "failed"; message: string; assertionResults: JsonAssertion[] }

// a test process to start, and the status and stderr tail it ended with. a null status means it did not finish
type TestSpawn = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }
type SpawnedTests = { status: number | null; stderr: string }

// the stderr tail each workspace keeps for Bun's totals and the part of it echoed to the caller
const maxWorkspaceStderrBytes = 8 * 1024 * 1024
const maxEchoedStderrBytes = 16 * 1024

/**
 * Names the runner behind each workspace's own test script, or nothing when a workspace's script cannot be read.
 */
export function resolveWorkspaceTests(): WorkspaceTest[] | undefined {
	const workspaces: WorkspaceTest[] = []
	for (const directory of workspaceDirectories().sort()) {
		const scripts = readManifest(directory).scripts
		if (typeof scripts?.test !== "string") {
			continue
		}

		// read the whole suite by its exit status when one workspace's script is read by its exit status
		const command = resolveTestCommand(scripts)
		if (command.kind !== "runner" || (command.scriptWithoutPipe && !hasBinaries(directory))) {
			return undefined
		}
		workspaces.push({ directory, command })
	}
	return workspaces.length ? workspaces : undefined
}

/**
 * Reports whether a script run without its pipe into tee finds installed binaries. Yarn PnP writes none.
 */
export function hasBinaries(directory = "."): boolean {
	return existsSync(join(directory, "node_modules/.bin")) || existsSync("node_modules/.bin")
}

/**
 * Runs the root test script through the package manager with the runner's reporter and returns its status.
 */
export function runTestScript(options: { command: ResolvedTestCommand; path: string }): number {
	const testSpawn = prepareTestSpawn({ ...options, directory: "." })
	const [file = "", ...args] = testSpawn.argv
	return spawnSync(file, args, { env: testSpawn.env, stdio: "inherit" }).status ?? 1
}

type PrepareTestSpawnOptions = { command: ResolvedTestCommand; path: string; directory: string; workerCount?: number }

// prepare one test script with the runner's reporter, from the root or a workspace
function prepareTestSpawn(options: PrepareTestSpawnOptions): TestSpawn {
	const { command, path, directory, workerCount } = options
	const manager = detectPackageManager(readManifest("."))
	const args = [...reporterArguments(command, path), ...toWorkerArguments(command, workerCount)]
	const environment = { ...process.env, ...reporterEnvironment(command, path) }

	// run a script piped into tee without the pipe, so the runner's own status counts
	const scriptWithoutPipe = command.kind === "runner" ? command.scriptWithoutPipe : undefined
	const isYarnClassic = manager === "yarn" && readToolName("yarn") !== "yarn-modern"
	if (scriptWithoutPipe) {
		// keep the pretest and posttest scripts around the test, and pass the reporter arguments after it
		const { pretestCommand, posttestCommand } = readTestHooks(directory)
		const pretest = pretestCommand ? `${pretestCommand} && ` : ""
		const posttest = posttestCommand ? ` && ${posttestCommand}` : ""
		const argv = ["sh", "-c", `${pretest}${scriptWithoutPipe} "$@"${posttest}`, "sh", ...args]
		return { argv, cwd: directory, env: { ...environment, PATH: toBinaryPath(directory) } }
	}

	// npm and Yarn 1 drop one separator before the script's arguments, and each npm script on the way drops another
	const npmScriptDepth = command.kind === "runner" ? command.npmScriptDepth : 0
	const separators = npmScriptDepth + Number(manager === "npm" || (isYarnClassic && npmScriptDepth > 0))
	const argv = [manager, "run", "test", ...(args.length ? Array(separators).fill("--") : []), ...args]
	return { argv, cwd: directory, env: environment }
}

// cap Vitest's workers to the workspace's portion of the vCPUs. Jest runs in band and Bun in one process
function toWorkerArguments(command: ResolvedTestCommand, workerCount: number | undefined): string[] {
	const isVitest = command.kind === "runner" && command.runner === "vitest"
	return isVitest && workerCount ? [`--maxWorkers=${workerCount}`] : []
}

// put the workspace's and the root's installed binaries ahead of the PATH, as the package manager does for a script
function toBinaryPath(directory: string): string {
	const binaryDirectories = [...new Set([join(directory, "node_modules/.bin"), "node_modules/.bin"])]
	const toAbsolute = (binaryDirectory: string): string => join(process.cwd(), binaryDirectory)
	return [...binaryDirectories.map(toAbsolute), process.env.PATH].filter(Boolean).join(":")
}

/**
 * Returns the commands that run a folder's pretest and posttest scripts, which npm, Yarn 1 and Bun run around its test
 * script.
 */
export function readTestHooks(directory: string): { pretestCommand?: string; posttestCommand?: string } {
	const manager = detectPackageManager(readManifest("."))
	const isHookRunner =
		manager === "npm" || manager === "bun" || (manager === "yarn" && readToolName("yarn") !== "yarn-modern")
	const scripts = isHookRunner ? (readManifest(directory).scripts ?? {}) : {}
	return {
		pretestCommand: scripts.pretest ? `${manager} run pretest` : undefined,
		posttestCommand: scripts.posttest ? `${manager} run posttest` : undefined,
	}
}

/**
 * Runs shell commands at the repository root with its installed binaries on the PATH and returns their status.
 */
export function runRootCommands(commands: string): number {
	const environment = { ...process.env, PATH: toBinaryPath(".") }
	return spawnSync("sh", ["-c", commands], { env: environment, stdio: "inherit" }).status ?? 1
}

/**
 * Starts a test process without input and keeps only the last bytes of its stderr, so no output overflows a buffer.
 */
export function spawnTests(
	options: Partial<TestSpawn> & { argv: string[]; stdout: "inherit" | "ignore"; maxStderrBytes: number },
): Promise<SpawnedTests> {
	const [file = "", ...args] = options.argv
	const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", options.stdout, "pipe"] })
	const stderr = readTail(child.stderr, options.maxStderrBytes)

	// report a process that failed to start or ended on a signal as unfinished
	return new Promise((resolve) => {
		child.once("error", () => resolve({ status: null, stderr: "" }))
		child.once("close", async (code, signal) => resolve({ status: signal ? null : code, stderr: await stderr }))
	})
}

// keep the last bytes of a stream, and drop the first line when the cut lands inside it
function readTail(stream: Readable, maxBytes: number): Promise<string> {
	const chunks: Buffer[] = []
	let size = 0
	let isCut = false
	stream.on("data", (chunk: Buffer) => {
		chunks.push(chunk)
		size += chunk.length

		// drop the oldest chunks once the newer ones fill the tail
		while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= maxBytes) {
			size -= chunks.shift()?.length ?? 0
			isCut = true
		}
	})

	// decode the tail once the stream ends
	return new Promise((resolve) => {
		stream.once("end", () => {
			const bytes = Buffer.concat(chunks)
			const text = bytes.subarray(Math.max(0, bytes.length - maxBytes)).toString("utf8")
			resolve(isCut || bytes.length > maxBytes ? text.slice(text.indexOf("\n") + 1) : text)
		})
	})
}

type RunWorkspaceTestsOptions = { workspaces: WorkspaceTest[]; path: string; maxWorkspaceReportBytes: number }

/**
 * Runs each workspace's test script on its own report beside the merged one, as many at once as the capture
 * filesystem holds at `maxWorkspaceReportBytes` each and at most one per vCPU. Each run gets its portion of the vCPUs
 * for Vitest's workers. It checks each report against its own run and writes one merged report in workspace order, in
 * the JSON shape Jest and Vitest use.
 */
export async function runWorkspaceTests({
	workspaces,
	path,
	maxWorkspaceReportBytes,
}: RunWorkspaceTestsOptions): Promise<number> {
	const root = process.cwd()
	const reportPath = isAbsolute(path) ? path : join(root, path)

	// hold each workspace's status and inventory at its own index, so the order never depends on timing
	const statuses: number[] = []
	const inventories: TestInventory[] = []
	let nextIndex = 0
	let failure: { error: unknown } | undefined

	// run only as many workspaces at once as the capture filesystem holds reports for, and divide the vCPUs between them
	const fittingWorkspaceCount = Math.max(1, Math.floor(testCaptureBytes / maxWorkspaceReportBytes))
	const concurrentWorkspaceCount = Math.min(availableParallelism(), fittingWorkspaceCount, workspaces.length)
	const allocation = {
		workerCount: Math.max(1, Math.floor(availableParallelism() / concurrentWorkspaceCount)),
		maxReportBytes: maxWorkspaceReportBytes,
	}

	// take the next workspace until every one has run or one has failed, and start no more after a failure
	const runNextWorkspaces = async (): Promise<void> => {
		while (nextIndex < workspaces.length && !failure) {
			const index = nextIndex++
			const workspace = workspaces[index] as WorkspaceTest

			// give each workspace its own report beside the merged one
			try {
				const workspaceReportPath = `${reportPath}-workspace-${index}`
				const workspaceTestResult = await runWorkspaceTest({
					workspace,
					reportPath: workspaceReportPath,
					root,
					...allocation,
				})
				statuses[index] = workspaceTestResult.status
				inventories[index] = workspaceTestResult.inventory
			} catch (error) {
				// keep the first failure for after the running workspaces finish
				failure ??= { error }
			}
		}
	}
	try {
		// leave the merged report empty while the workspaces run
		writeFileSync(reportPath, "")
		await Promise.all(Array.from({ length: concurrentWorkspaceCount }, runNextWorkspaces))

		// raise the first failure once every running workspace has finished, so its reason is the last line printed
		if (failure) {
			throw failure.error
		}

		// write every workspace's cases in workspace order, with the first failing status in that order
		writeFileSync(reportPath, JSON.stringify(toJsonReport(inventories, root)))
		return statuses.find((status) => status !== 0) ?? 0
	} catch (error) {
		// leave no partial report behind to be read as the whole suite
		writeFileSync(reportPath, "")
		throw error
	}
}

// run one workspace's test script on a fresh report of its own, and read it against that run's own stderr
async function runWorkspaceTest(options: {
	workspace: WorkspaceTest
	reportPath: string
	root: string
	workerCount: number
	maxReportBytes: number
}): Promise<{ status: number; inventory: TestInventory }> {
	const { workspace, reportPath, root, workerCount, maxReportBytes } = options

	// create the report empty, and remove it once it is read
	writeFileSync(reportPath, "")
	try {
		// run the script and echo a bounded part of the stderr it kept
		const { command, directory } = workspace
		const testSpawn = prepareTestSpawn({ command, path: reportPath, directory, workerCount })
		const spawnedTests = await spawnTests({ ...testSpawn, stdout: "inherit", maxStderrBytes: maxWorkspaceStderrBytes })
		process.stderr.write(spawnedTests.stderr.slice(-maxEchoedStderrBytes))

		// require a report of its own within its share of the capture filesystem
		const reportBytes = statSync(reportPath).size
		if (!reportBytes) {
			throw new Error(guestFailureReasons.unusableWorkspaceReport)
		}
		if (reportBytes > maxReportBytes) {
			throw new Error(guestFailureReasons.workspaceReportSizeLimit)
		}

		// read the report the way a root runner's is read
		const text = readFileSync(reportPath, "utf8")
		const inventory = toInventory({ text, stderr: spawnedTests.stderr, root: join(root, directory) })

		// name the files from the project root
		return { status: spawnedTests.status ?? 1, inventory: toRootInventory(inventory, directory) }
	} finally {
		rmSync(reportPath, { force: true })
	}
}

// name each file from the project root
function toRootInventory(inventory: TestInventory, directory: string): TestInventory {
	const toRoot = (file: string): string => posix.join(directory, file)
	return {
		counts: inventory.counts,
		cases: inventory.cases.map((entry) => ({ ...entry, file: toRoot(entry.file) })),
		discoveredFiles: (inventory.discoveredFiles ?? []).map(toRoot),
		testFileErrors: inventory.testFileErrors.map((entry) => ({ ...entry, file: toRoot(entry.file) })),
	}
}

// write the merged inventories as one report
function toJsonReport(inventories: TestInventory[], root: string): Record<string, unknown> {
	const suites = new Map<string, JsonSuite>()
	const testFileErrorSuites: JsonSuite[] = []
	const ensureSuite = (file: string): JsonSuite => {
		const suite = suites.get(file) ?? { name: join(root, file), status: "passed", message: "", assertionResults: [] }
		suites.set(file, suite)
		return suite
	}

	// add every discovered file, then its cases under the titles the JSON reader joins again
	for (const inventory of inventories) {
		inventory.discoveredFiles?.forEach(ensureSuite)

		// fail the file when one of its cases failed
		for (const { file, name, status } of inventory.cases) {
			const suite = ensureSuite(file)
			const titles = toTitles(name)
			const fullName = [...titles.ancestorTitles, titles.title].join(" ")
			suite.assertionResults.push({ status, ...titles, fullName })
			suite.status = status === "failed" ? "failed" : suite.status
		}

		// give each test file error a failed suite without cases, so the reader keeps it beside the file's failed cases
		for (const { file, reason } of inventory.testFileErrors) {
			testFileErrorSuites.push({ name: join(root, file), status: "failed", message: reason, assertionResults: [] })
		}
	}

	// count the cases the way the JSON reader checks them
	const cases = inventories.flatMap((inventory) => inventory.cases)
	const count = (status: TestCase["status"]): number => cases.filter((entry) => entry.status === status).length
	return {
		numTotalTests: cases.length,
		numPassedTests: count("passed"),
		numFailedTests: count("failed"),
		numPendingTests: count("skipped"),
		numTodoTests: count("todo"),
		testResults: [...suites.values(), ...testFileErrorSuites],
	}
}

// split a case identity back into the titles jsonCaseName joined
function toTitles(name: string): { title: string; ancestorTitles: string[] } {
	if (!name.startsWith("[")) {
		return { title: name, ancestorTitles: [] }
	}
	const parts: string[] = JSON.parse(name)
	return { title: parts.at(-1) ?? "", ancestorTitles: parts.slice(0, -1) }
}
