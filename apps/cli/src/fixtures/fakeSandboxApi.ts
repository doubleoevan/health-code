import { randomUUID } from "node:crypto"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Sandbox, SandboxProvider } from "health-code"
import { recordOwnedRuntimes } from "../recordOwnedRuntimes.ts"

// one runtime as its file holds it
type StoredRuntime = { id: string; createdAt: number }

// the folder, name and creation time of one fake runtime
type WriteRuntimeOptions = { runtimeFolder: string; name: string; createdAt?: number }

/**
 * Writes a runtime into the fake account's folder, named for the runtime and holding its id and creation time.
 */
export async function writeRuntime({
	runtimeFolder,
	name,
	createdAt = Date.now(),
}: WriteRuntimeOptions): Promise<void> {
	const runtime: StoredRuntime = { id: randomUUID(), createdAt }
	await writeFile(join(runtimeFolder, name), JSON.stringify(runtime))
}

/**
 * Creates a Sandbox Provider and a fake of the sandbox API's runtime listing and deletes that keep each runtime as a file, so a
 * second process sees the runtimes a killed one created.
 */
export function createFakeSandboxApi(runtimeFolder: string): { provider: SandboxProvider; request: typeof fetch } {
	// create and delete a repository runtime by writing and removing its file
	const provider = {
		async createSandbox(name: string): Promise<Sandbox> {
			await writeRuntime({ runtimeFolder, name })
			return { id: name }
		},
		async destroySandbox(sandbox: Sandbox): Promise<void> {
			await rm(join(runtimeFolder, sandbox.id), { force: true })
		},
	} as unknown as SandboxProvider

	// read every stored runtime with its name
	const readRuntimes = async (): Promise<(StoredRuntime & { name: string })[]> => {
		const names = await readdir(runtimeFolder)
		const toRuntime = async (name: string): Promise<StoredRuntime & { name: string }> => ({
			name,
			...(JSON.parse(await readFile(join(runtimeFolder, name), "utf8")) as StoredRuntime),
		})
		return Promise.all(names.map(toRuntime))
	}

	// answer the listing in one page, and a delete by id with 404 for a runtime that is gone
	const request = (async (input, init) => {
		const url = new URL(String(input))
		const runtimes = await readRuntimes()
		if (init?.method !== "DELETE") {
			const toListed = ({ id, name, createdAt }: StoredRuntime & { name: string }): object => ({
				id,
				display_name: name,
				revision: 1,
				created_at: new Date(createdAt).toISOString(),
			})
			return Response.json({ data: runtimes.map(toListed), pagination: { has_more: false, next_cursor: null } })
		}

		// delete the runtime the address names
		const deletedRuntime = runtimes.find((runtime) => url.pathname === `/v2/runtimes/${runtime.id}`)
		if (!deletedRuntime) {
			return new Response("", { status: 404 })
		}

		// remove its file and answer the delete
		await rm(join(runtimeFolder, deletedRuntime.name), { force: true })
		return new Response("", { status: 200 })
	}) as typeof fetch
	return { provider, request }
}

// run as a script with a record folder and a runtime folder: reclaim, create one runtime and wait to be killed
if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [folder = "", runtimeFolder = ""] = process.argv.slice(2)
	const provider = await recordOwnedRuntimes({ ...createFakeSandboxApi(runtimeFolder), token: "runta-token", folder })
	await provider.createSandbox(`health-code-${randomUUID()}`, { timeoutMs: 60_000 })
	console.log("created")
	setInterval(() => undefined, 60_000)
}
