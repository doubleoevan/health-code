import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"

// the staging folder beside the incremental build info, and the folders another build owns inside dist
const staging = ".tsbuild/dist"
const keptFolders = ["cli"]

// each Guest bundle, its file in dist and the defines it needs
export const guestBundles: [string, string, string[]][] = [
	["guest/project.ts", "project.mjs", ["--define", '__dirname="."', "--define", '__filename="./index.js"']],
	["guest/observe.ts", "observe.mjs", []],
	["guest/agent.ts", "agent.mjs", []],
	["guest/managePatch.ts", "patch.mjs", []],
	["guest/nodeTestReporter.ts", "nodeTestReporter.mjs", []],
]

/**
 * Builds the library and its Guest bundles in a staging folder, then moves them into dist, so a process that loads
 * the library while it builds always finds every file.
 */
function buildLibrary(): void {
	rmSync(staging, { recursive: true, force: true })
	rmSync(".tsbuild/publish.tsbuildinfo", { force: true })

	// stop before dist changes when any step fails
	run("tsc", ["-p", "tsconfig.build.json", "--outDir", staging])
	for (const [entry, file, defines] of guestBundles) {
		run("bun", ["build", entry, "--target=node", "--format=esm", ...defines, `--outfile=${join(staging, file)}`])
	}
	swapIntoDist({ staging, dist: "dist" })
}

// leave NODE_ENV out. bun inlines it into the Guest bundles and a test runner sets it
function run(file: string, args: string[]): void {
	const { NODE_ENV: _, ...environment } = process.env
	const result = spawnSync(file, args, { stdio: "inherit", env: environment })
	if (result.status !== 0) {
		throw new Error(`${file} ${args[0]} failed`)
	}
}

/**
 * Renames each staged file over its copy in dist, then removes the files the new build no longer writes.
 */
function swapIntoDist(options: { staging: string; dist: string }): void {
	const { staging, dist } = options
	const stagedFiles = listFiles(staging)

	// move new files first, so a replaced file never imports one that is not there yet. a rename replaces a file at once
	const isNew = (file: string): boolean => !existsSync(join(dist, file))
	for (const file of [...stagedFiles.filter(isNew), ...stagedFiles.filter((file) => !isNew(file))]) {
		mkdirSync(dirname(join(dist, file)), { recursive: true })
		renameSync(join(staging, file), join(dist, file))
	}

	// remove what the old build left, except the folders another build owns
	const currentFiles = new Set(stagedFiles)
	const isKept = (file: string): boolean => keptFolders.some((folder) => file.startsWith(`${folder}/`))
	for (const file of listFiles(dist)) {
		if (!currentFiles.has(file) && !isKept(file)) {
			rmSync(join(dist, file))
		}
	}

	// drop the emptied staging folder
	rmSync(staging, { recursive: true, force: true })
}

// list the files under a folder by their relative paths
function listFiles(folder: string): string[] {
	if (!existsSync(folder)) {
		return []
	}
	const entries = readdirSync(folder, { recursive: true, encoding: "utf8" })
	return entries.filter((entry) => statSync(join(folder, entry)).isFile()).sort()
}

if (import.meta.main) {
	buildLibrary()
}
