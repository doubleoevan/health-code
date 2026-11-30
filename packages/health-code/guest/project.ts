import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { limitSettings } from "../src/limitSettings.ts"
import { checkRegistryTarget, type TargetCheck } from "../src/upgrades/checkUpgradeTarget.ts"
import { fetchRegistryVersions, isPackageName } from "../src/upgrades/fetchRegistryVersions.ts"
import {
	bumpDependency,
	detectPackageManager,
	detectProject,
	readCheckoutDeclaredPackageManager,
	readToolName,
} from "./detectProject.ts"
import { measureTests } from "./measureTests.ts"
import { readLifecycleHookSignatures, readPatchVerificationInputs } from "./readPatchVerificationInputs.ts"
import { readManifest } from "./readProjectFiles.ts"
import { readReleaseAge } from "./readReleaseAge.ts"
import { readTestReport, reportPath } from "./readTestReport.ts"
import { installedBytes, readChangelog, readUsage } from "./readUsage.ts"
import { removeOutdatedLockfileEntries } from "./removeOutdatedLockfileEntries.ts"
import { type ResolvedTestCommand, resolveTestCommand } from "./resolveTestCommand.ts"
import {
	hasBinaries,
	readTestHooks,
	resolveWorkspaceTests,
	runRootCommands,
	runTestScript,
	runWorkspaceTests,
} from "./runTestScripts.ts"

function execute(argv: string[], environment: NodeJS.ProcessEnv = {}): number {
	// require an executable before starting a child process
	const [file, ...args] = argv
	if (!file) {
		throw new Error(guestFailureReasons.missingCommand)
	}
	const result = spawnSync(file, args, { stdio: "inherit", env: { ...process.env, ...environment } })
	return result.status ?? 1
}

// resolve the lockfile without running install scripts
function resolveLock(manager: string): number {
	if (manager === "npm") {
		removeOutdatedLockfileEntries()
		return execute(["npm", "install", "--package-lock-only", "--ignore-scripts"])
	}
	if (manager === "yarn") {
		// select the lockfile mode supported by this yarn version
		const modern = readToolName("yarn") === "yarn-modern"
		return execute(modern ? ["yarn", "install", "--mode=update-lockfile"] : ["yarn", "install", "--ignore-scripts"])
	}
	return execute([manager, "install", "--lockfile-only", "--ignore-scripts"])
}

// separate the script policy from the install target
function install(args: string[]): number {
	const skipsScripts = args.includes("--ignore-scripts")
	const [name, target] = args.filter((argument) => argument !== "--ignore-scripts")
	const scripts = skipsScripts ? ["--ignore-scripts"] : []

	// determine the workspace manager before handling install modes
	const manager = detectPackageManager(readManifest("."))

	// resolve only the lockfile when requested
	if (name === "--resolve-lock") {
		return resolveLock(manager)
	}

	// apply the requested version before updating the lock
	if (name && target && name !== "--update-lock") {
		bumpDependency(name, target)
	}

	// remove outdated lockfile entries only before a changed install
	if (manager === "npm") {
		if (name) {
			removeOutdatedLockfileEntries()
		}
		return execute(["npm", name ? "install" : "ci", ...scripts])
	}

	// choose frozen or mutable installs for the detected manager
	if (manager === "yarn") {
		return installYarn(Boolean(name), skipsScripts)
	}
	if (name && manager === "pnpm") {
		return execute([manager, "install", "--no-frozen-lockfile", ...scripts])
	}
	return execute([manager, "install", ...(name ? [] : ["--frozen-lockfile"]), ...scripts])
}

// enable lockfile edits only for a changed yarn install
function installYarn(changed: boolean, skipsScripts: boolean): number {
	const modern = readToolName("yarn") === "yarn-modern"
	if (changed && modern) {
		process.env.YARN_ENABLE_IMMUTABLE_INSTALLS = "false"
	}

	// match the lockfile and script flags to this yarn version
	const frozen = changed ? [] : [modern ? "--immutable" : "--frozen-lockfile"]
	const scripts = skipsScripts ? [modern ? "--mode=skip-build" : "--ignore-scripts"] : []
	return execute(["yarn", "install", ...frozen, ...scripts])
}

type TestsOptions = { isProtectedReport: boolean; maxWorkspaceReportBytes: number }

// prepare a reporter path for the project's test script
async function tests({ isProtectedReport, maxWorkspaceReportBytes }: TestsOptions): Promise<number> {
	const command = readResolvedTestCommand()
	mkdirSync(".health-code", { recursive: true })
	if (!isProtectedReport) {
		rmSync(reportPath, { force: true })
	}

	// write a protected report inside the folder the test capture mounts
	const path = isProtectedReport ? "/inspection-report/report" : reportPath

	// run the root test script unless it is a workspace runner every workspace's script can stand in for
	const workspaces = command.kind === "workspaces" ? resolveWorkspaceTests() : undefined
	if (command.kind !== "workspaces" || !workspaces) {
		return runTestScript({ command, path })
	}

	// run the root pretest and the commands chained before the workspace runner, then each workspace's own test script
	// in place of the runner
	const { pretestCommand, posttestCommand } = readTestHooks(".")
	const precedingScript = [pretestCommand, command.precedingScript].filter(Boolean).join(" && ")
	const precedingStatus = precedingScript ? runRootCommands(precedingScript) : 0
	if (precedingStatus !== 0) {
		return precedingStatus
	}

	// run the root posttest after workspace tests that passed, as the package manager does
	const testStatus = await runWorkspaceTests({ workspaces, path, maxWorkspaceReportBytes })
	return testStatus === 0 && posttestCommand ? runRootCommands(posttestCommand) : testStatus
}

// read the report limit each workspace gets, or its default when the host passes none
function readWorkspaceReportBytes(args: string[]): number {
	const prefix = "--workspace-report-bytes="
	const text = args.find((argument) => argument.startsWith(prefix))?.slice(prefix.length)

	// take the default when the flag is absent
	const { defaultValue, floor = 0, ceiling } = limitSettings.workspaceReportSize
	const maxWorkspaceReportBytes = text === undefined ? defaultValue : Number(text)

	// reject a value the host's own limit check would reject
	const isInRange = maxWorkspaceReportBytes >= floor && maxWorkspaceReportBytes <= ceiling
	if (!Number.isSafeInteger(maxWorkspaceReportBytes) || !isInRange) {
		throw new Error(guestFailureReasons.invalidTestCapture)
	}
	return maxWorkspaceReportBytes
}

// read the root test script. read a script run outside its package manager by its exit status without
// node_modules/.bin, as under Yarn PnP
function readResolvedTestCommand(): ResolvedTestCommand {
	const command = resolveTestCommand(readManifest(".").scripts)
	const isPipeWithoutBinaries = command.kind === "runner" && command.scriptWithoutPipe && !hasBinaries()
	const isChainWithoutBinaries = command.kind === "workspaces" && command.precedingScript && !hasBinaries()
	const isExitOnlyWorkspaces = command.kind === "workspaces" && !resolveWorkspaceTests()
	return isPipeWithoutBinaries || isChainWithoutBinaries || isExitOnlyWorkspaces ? { kind: "exit" } : command
}

function discoverVersions(args: string[]): ReturnType<typeof fetchRegistryVersions> {
	// Return completed packages before the supervising command times out.
	const prefix = "--timeout-ms="
	const budget = args[0]?.startsWith(prefix) ? Number(args[0].slice(prefix.length)) : undefined
	const signal = budget === undefined ? undefined : AbortSignal.timeout(budget)

	// Offer only releases the repository's own policy would install.
	const releaseAge = readReleaseAge(detectPackageManager(readManifest(".")))
	return fetchRegistryVersions(budget === undefined ? args : args.slice(1), { releaseAge, signal })
}

// check one named version under the package manager's release age
async function checkTarget([name = "", to = "", ...lockedVersions]: string[]): Promise<TargetCheck> {
	const releaseAge = readReleaseAge(detectPackageManager(readManifest(".")))
	const check = await checkRegistryTarget({ dependency: name, to, lockedVersions, registry: { releaseAge } })
	if (check === "invalid-name") {
		throw new Error(guestFailureReasons.invalidPackageName)
	}

	// report a registry that sent no record as unavailable
	return typeof check === "string" ? { status: "unavailable", eligibleDependencyVersions: [] } : check
}

// dispatch the requested guest operation
async function main(): Promise<void> {
	const [action, ...args] = process.argv.slice(2)
	switch (action) {
		case "lifecycle":
			console.log(JSON.stringify(readLifecycleHookSignatures()))
			break

		// return a page of patch verification inputs
		case "integrity": {
			const [testCaseOffset = Number.NaN, fileAndHookEntryOffset] = args.map(Number)
			const page = readPatchVerificationInputs(testCaseOffset, fileAndHookEntryOffset)

			// Preserve the field names used by sandbox providers on the wire.
			console.log(
				JSON.stringify({
					files: page.projectFilePaths,
					hooks: page.lifecycleHookSignatures,
					discoveredFiles: page.discoveredTestFiles,
					cases: page.cases,
					testFileErrors: page.testFileErrors,
					nextMetadataOffset: page.nextFileAndHookEntryOffset,
				}),
			)
			break
		}
		case "changelog":
		case "usage": {
			// validate the dependency before looking up package evidence
			if (!args[0] || !isPackageName(args[0])) {
				throw new Error(guestFailureReasons.invalidPackageName)
			}
			console.log(JSON.stringify(action === "usage" ? readUsage(args[0]) : readChangelog(args[0])))
			break
		}

		// report installed size or project inventory
		case "installed-size":
			console.log(JSON.stringify(installedBytes()))
			break
		case "detect":
			console.log(JSON.stringify(detectProject()))
			break

		// report the declared package manager version from committed files
		case "declared-package-manager":
			console.log(JSON.stringify(readCheckoutDeclaredPackageManager()))
			break

		// distinguish a bounded historical lookup from the upgrade menu lookup
		case "lookup":
			console.log(JSON.stringify(await fetchRegistryVersions(args.slice(0, 5), { includePrevious: true })))
			break
		case "registry":
			console.log(JSON.stringify(await discoverVersions(args)))
			break

		// report one named version's status as a target
		case "target":
			console.log(JSON.stringify(await checkTarget(args)))
			break

		// run install and type checks through the detected manager
		case "install":
			process.exitCode = install(args)
			break
		case "typecheck": {
			const options = args[0] === "build" ? ["-b"] : ["--noEmit"]
			const local = join("node_modules", ".bin", "tsc")

			// prefer the local compiler and fall back to yarn execution
			process.exitCode = existsSync(local)
				? execute([local, ...options])
				: detectPackageManager(readManifest(".")) === "yarn"
					? execute(["yarn", "exec", "tsc", ...options])
					: 1
			break
		}

		// capture test evidence with the supervisor-selected reporter
		case "capture-tests":
			process.exitCode = await measureTests(args[0] ?? "", args.slice(1))
			break
		case "tests": {
			const maxWorkspaceReportBytes = readWorkspaceReportBytes(args)
			process.exitCode = await tests({ isProtectedReport: args[0] === "--inventory", maxWorkspaceReportBytes })
			break
		}

		// read the test results for the selected runner
		case "report":
			console.log(JSON.stringify(readTestReport(readResolvedTestCommand(), args[0] === "--protected")))
			break
		default:
			throw new Error(guestFailureReasons.unknownProjectCommand)
	}
}

// send command errors to stderr and signal failure
main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : guestFailureReasons.projectCommandFailed)
	process.exitCode = 1
})
