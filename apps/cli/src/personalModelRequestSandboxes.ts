import { createHash } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import {
	builtInLimits,
	createSandboxProvider,
	isModelRequestSandboxName,
	type ModelRequestSandbox,
	type SandboxProvider,
	SandboxUnavailableError,
} from "health-code"

import { z } from "zod"
import { readExitedRecords, toOwnerRecordPath, writeOwnerRecord } from "./ownerRecords.ts"
import { modelRequestSandboxCleanupError, sandboxOperation } from "./probeModelRequestSandbox.ts"
import { recordOwnedRuntimes } from "./recordOwnedRuntimes.ts"
import { UserError } from "./userError.ts"

export type PersonalProvider = SandboxProvider & { modelRequestSandbox: ModelRequestSandbox }

const ownerRoot = (): string => join(homedir(), ".health-code", "relay-owners")

function ownerFolder(identity: string): string {
	const owner = createHash("sha256").update(hostname()).update("\0").update(identity).digest("hex")
	return join(ownerRoot(), owner)
}

/**
 * Resolves the authenticated organization's recovery directory across token rotations.
 */
export async function organizationFolder({
	token,
	end,
	request = fetch,
}: {
	token: string
	end: number
	request?: typeof fetch
}): Promise<string> {
	try {
		const response = await request("https://api.runta.com/v2/model-providers", {
			headers: { authorization: `Bearer ${token}` },
			redirect: "error",
			signal: sandboxOperation({ end, cap: builtInLimits.controlCallMs }).signal,
		})
		if (!response.ok) {
			await response.body?.cancel()
			throw new SandboxUnavailableError(toUnavailableReason(response.status))
		}

		// Only the authenticated organization identifier belongs in the ownership scope.
		const { organization_id: id } = z
			.object({ organization_id: z.string().min(1).max(128) })
			.parse(await response.json())
		return ownerFolder(id)
	} catch (error) {
		// a failed connection or timeout is temporary
		if (error instanceof SandboxUnavailableError) {
			throw error
		}
		if (error instanceof TypeError || error instanceof DOMException) {
			throw new SandboxUnavailableError("unavailable")
		}
		throw new UserError(
			"Could not verify the Runta organization. Check account access to list model providers and retry.",
		)
	}
}

// name why Runta rejected the request
function toUnavailableReason(status: number): SandboxUnavailableError["reason"] {
	if (status === 401) {
		return "authentication"
	}
	return status === 403 ? "permission" : "unavailable"
}

// the account token, the recovery deadline and the repository sandbox size
type PersonalProviderOptions = { token: string; end?: number; size?: { vcpus?: number; memoryMib?: number } }

/**
 * Creates a Sandbox Provider after reclaiming the runtimes exited processes left and the account's stale ones.
 */
export async function personalProvider({
	token,
	end = Date.now() + builtInLimits.recoveryMs,
	size = {},
}: PersonalProviderOptions): Promise<PersonalProvider> {
	const provider = createSandboxProvider({ token, ...size })
	const modelRequestSandbox = provider.modelRequestSandbox
	if (!modelRequestSandbox) {
		throw new UserError("Model request sandbox unavailable. Try again.")
	}

	// Resolve ownership before inspecting any local record.
	const folder = await organizationFolder({ token, end })
	await recoverModelRequestSandboxes({ modelRequestSandbox, folder, end })

	// reclaim repository runtimes and record each new one and each model request sandbox
	const ownedProvider = await recordOwnedRuntimes({ provider, token, folder })
	return { ...ownedProvider, modelRequestSandbox: recordOwnership(modelRequestSandbox, folder) }
}

type RecoverModelRequestSandboxesOptions = { modelRequestSandbox: ModelRequestSandbox; folder: string; end?: number }

/**
 * Reclaims recorded model request sandboxes belonging to exited processes within the recovery deadline.
 */
export async function recoverModelRequestSandboxes({
	modelRequestSandbox,
	folder,
	end = Date.now() + builtInLimits.recoveryMs,
}: RecoverModelRequestSandboxesOptions): Promise<void> {
	// read only the records of exited local owners that name a model request sandbox
	const unresolved: string[] = []
	for (const { runtimeName: name, file } of await readExitedRecords(folder, isModelRequestSandboxName)) {
		// Keep uncertain records for the next startup. A reused PID protects the live owner.
		try {
			const phase = await readFile(join(folder, file), "utf8").catch((error) => {
				if (error.code === "ENOENT") {
					return undefined
				}
				throw error
			})

			// Another session may already have reclaimed this recorded allocation.
			if (phase === undefined) {
				continue
			}
			await modelRequestSandbox.close(name, {
				...sandboxOperation({ end, cap: builtInLimits.sandboxCloseMs }),
				creationPending: phase !== "ready",
			})

			// Another session may already have removed this acknowledged record.
			await rm(join(folder, file), { force: true })
		} catch {
			unresolved.push(name)
		}
	}

	// Report every outstanding cleanup after attempting the other records.
	if (unresolved.length) {
		throw modelRequestSandboxCleanupError(unresolved.join(", "))
	}
}

/**
 * Records each allocation until the provider confirms deletion.
 */
export function recordOwnership(modelRequestSandbox: ModelRequestSandbox, folder: string): ModelRequestSandbox {
	const file = (name: string): string => {
		if (!isModelRequestSandboxName(name)) {
			throw new Error("Invalid model request sandbox identity")
		}
		return toOwnerRecordPath({ folder, runtimeName: name })
	}

	// Tie cleanup to the exclusive record created by this provider instance.
	const registered = new Map<string, Promise<void>>()
	return {
		...modelRequestSandbox,
		async open(name, route, operation): Promise<void> {
			const path = file(name)
			if (registered.has(name)) {
				throw new Error("Duplicate model request sandbox owner")
			}

			// Publish the durable intent before dispatching the create request.
			const record = writeOwnerRecord(path)
			registered.set(name, record)
			await record
			operation.signal?.throwIfAborted()
			await modelRequestSandbox.open(name, route, operation)

			// A crash before this marker leaves creation uncertain.
			await writeFile(path, "ready", { flag: "r+" })
		},
		async close(name, operation): Promise<void> {
			const owned = await registered.get(name)?.then(
				() => true,
				() => false,
			)
			if (!owned) {
				registered.delete(name)
				return
			}
			await modelRequestSandbox.close(name, operation)

			// Retire the private ownership record after remote deletion succeeds.
			await rm(file(name), { force: true })
			registered.delete(name)
		},
	}
}
