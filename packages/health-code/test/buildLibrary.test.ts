import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const library = fileURLToPath(new URL("..", import.meta.url))
const dist = join(library, "dist")

test("the library build never leaves dist without the entry and the Guest bundle a running site loads", async () => {
	const watched = [join(dist, "index.js"), join(dist, "project.mjs")]
	if (!watched.every((file) => existsSync(file))) {
		spawnSync(process.execPath, ["run", "build"], { cwd: library, stdio: "ignore" })
	}

	// plant a file the build no longer writes and one the CLI build owns
	mkdirSync(join(dist, "cli"), { recursive: true })
	writeFileSync(join(dist, "stale.js"), "")
	writeFileSync(join(dist, "cli/kept.js"), "")
	try {
		// look for the watched files on every turn of the event loop while the build runs
		const build = spawn(process.execPath, ["run", "build"], { cwd: library, stdio: "ignore" })
		let status: number | null | undefined
		build.on("exit", (code) => {
			status = code
		})

		// count every check that found a watched file missingCount, until the build exits
		let missingCount = 0
		while (status === undefined) {
			missingCount += watched.filter((file) => !existsSync(file)).length
			await new Promise((resolve) => setImmediate(resolve))
		}
		assert.equal(status, 0)
		assert.equal(missingCount, 0)

		// remove what the old build left and keep the CLI build's folder
		assert.equal(existsSync(join(dist, "stale.js")), false)
		assert.equal(existsSync(join(dist, "cli/kept.js")), true)
	} finally {
		rmSync(join(dist, "stale.js"), { force: true })
		rmSync(join(dist, "cli/kept.js"), { force: true })
	}
})
