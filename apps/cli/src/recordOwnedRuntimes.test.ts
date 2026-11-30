import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createFakeSandboxApi, writeRuntime } from "./fixtures/fakeSandboxApi.ts"
import { recordOwnedRuntimes, staleRuntimeAgeMs } from "./recordOwnedRuntimes.ts"
import { UserError } from "./userError.ts"

const ownerScript = fileURLToPath(new URL("./fixtures/fakeSandboxApi.ts", import.meta.url))
const token = "runta-token"

// make one folder for the ownership records and one for the account's runtimes
async function withFolders(work: (folder: string, runtimeFolder: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "health-code-runtimes-"))
	const folder = join(root, "records")
	const runtimeFolder = join(root, "runtimes")

	// run the work, then remove both folders
	try {
		await Promise.all([mkdir(folder), mkdir(runtimeFolder)])
		await work(folder, runtimeFolder)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}

test("a command killed after it created its repository runtime has that runtime reclaimed on the next start", async () => {
	await withFolders(async (folder, runtimeFolder) => {
		// start a process that creates a runtime, and kill it once the runtime exists
		const child = spawn(process.execPath, [ownerScript, folder, runtimeFolder], {
			stdio: ["ignore", "pipe", "inherit"],
		})
		const exited = new Promise((resolve) => child.on("exit", resolve))
		await new Promise<void>((resolve) =>
			child.stdout.on("data", (chunk) => String(chunk).includes("created") && resolve()),
		)
		child.kill("SIGKILL")
		await exited

		// check the killed process left its runtime and its record
		const [runtimeName] = await readdir(runtimeFolder)
		assert.match(runtimeName ?? "", /^health-code-[\da-f-]{36}$/)
		assert.deepEqual(await readdir(folder), [`${child.pid}.${runtimeName}`])

		// check the next start deletes both before it creates anything, though the runtime is young
		await recordOwnedRuntimes({ ...createFakeSandboxApi(runtimeFolder), token, folder })
		assert.deepEqual([await readdir(runtimeFolder), await readdir(folder)], [[], []])
	})
})

test("the start deletes Health Code runtimes past the inspection limit ceiling and the cleanup reserve, and leaves the rest", async () => {
	await withFolders(async (folder, runtimeFolder) => {
		// leave old and young runtimes of Health Code and of other owners
		const old = Date.now() - staleRuntimeAgeMs - 60_000
		const young = Date.now() - staleRuntimeAgeMs + 60_000
		const runtimes = {
			[`health-code-${randomUUID()}`]: old,
			[`health-code-${randomUUID()}-relay`]: old,
			[`health-code-${randomUUID()}`]: young,
			[`hc-site-main-${randomUUID()}`]: old,
			"another-runtime": old,
		}
		for (const [name, createdAt] of Object.entries(runtimes)) {
			await writeRuntime({ runtimeFolder, name, createdAt })
		}

		// keep only the young runtime and the runtimes Health Code's CI command does not own
		await recordOwnedRuntimes({ ...createFakeSandboxApi(runtimeFolder), token, folder })
		const kept = Object.keys(runtimes).slice(2).sort()
		assert.deepEqual((await readdir(runtimeFolder)).sort(), kept)
	})
})

test("a failed deletion names the recorded runtime and keeps its record for the next start", async () => {
	await withFolders(async (folder, runtimeFolder) => {
		// leave the runtime and record of a process that has exited
		const name = `health-code-${randomUUID()}`
		await writeRuntime({ runtimeFolder, name })
		const record = `99999999.${name}`
		await writeFile(join(folder, record), "")

		// answer every delete with a server error
		const { provider, request } = createFakeSandboxApi(runtimeFolder)
		const failingRequest = (async (input, init) =>
			init?.method === "DELETE" ? new Response("", { status: 500 }) : request(input, init)) as typeof fetch
		await assert.rejects(
			recordOwnedRuntimes({ provider, request: failingRequest, token, folder }),
			(error) =>
				error instanceof UserError && error.message === `Sandbox cleanup failed. Check ${name} in Runta and retry.`,
		)
		assert.deepEqual([await readdir(runtimeFolder), await readdir(folder)], [[name], [record]])
	})
})
