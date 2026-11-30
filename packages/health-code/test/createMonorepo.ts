import { type SpawnSyncReturns, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { collectJsonInventory } from "../guest/collectTestInventory.ts"
import type { TestInventory } from "../src/contracts.ts"

const project = fileURLToPath(new URL("../guest/project.ts", import.meta.url))

// a Bun monorepo fixture, a writer for its files and a runner for one Guest project command inside it
export type Monorepo = {
	directory: string
	write: (path: string, text: string, mode?: number) => void
	guest: (action: string, ...args: string[]) => SpawnSyncReturns<string>
}

/**
 * Creates a monorepo whose root test script is a fake turbo that records each run in `turbo-ran`.
 */
export function createMonorepo(): Monorepo {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "health-code-workspace-tests-")))
	const write = (path: string, text: string, mode = 0o644): void => {
		mkdirSync(join(directory, path, ".."), { recursive: true })
		writeFileSync(join(directory, path), text, { mode })
	}
	const guest = (action: string, ...args: string[]): SpawnSyncReturns<string> =>
		spawnSync(process.execPath, [project, action, ...args], {
			cwd: directory,
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		})

	// write the root manifest, lockfile and turbo
	write("node_modules/.bin/turbo", "#!/bin/sh\ntouch turbo-ran\n", 0o755)
	write("bun.lock", JSON.stringify({ lockfileVersion: 1, workspaces: {} }))
	write(
		"package.json",
		JSON.stringify({ name: "fixture", workspaces: ["packages/*"], scripts: { test: "turbo run test" } }),
	)
	return { directory, write, guest }
}

/**
 * Reads the merged report a workspace run left.
 */
export function readMergedReport(directory: string): TestInventory {
	return collectJsonInventory(readFileSync(join(directory, ".health-code/test-results"), "utf8"), directory)
}
