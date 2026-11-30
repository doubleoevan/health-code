import { rm } from "node:fs/promises"
import { join } from "node:path"
import {
	builtInLimits,
	InspectionError,
	limitSettings,
	reconcileSandboxes,
	type Sandbox,
	type SandboxProvider,
} from "health-code"
import { readExitedRecords, toOwnerRecordPath, writeOwnerRecord } from "./ownerRecords.ts"
import { UserError } from "./userError.ts"

// the name of a repository runtime and the prefix every Health Code runtime in the account shares
const runtimePrefix = "health-code-"
const repositoryRuntimeName = /^health-code-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

// the age no live Inspection reaches: the inspection limit ceiling plus the cleanup reserve
export const staleRuntimeAgeMs = limitSettings.inspectionTime.ceiling + builtInLimits.teardownMs

type RecordOwnedRuntimesOptions<Provider extends SandboxProvider> = {
	provider: Provider
	token: string
	folder: string
	request?: typeof fetch
}

/**
 * Deletes the repository runtimes exited processes left and every stale Health Code runtime in the account, then
 * returns the provider with each repository runtime it creates recorded until its deletion is confirmed.
 */
export async function recordOwnedRuntimes<Provider extends SandboxProvider>({
	provider,
	token,
	folder,
	request,
}: RecordOwnedRuntimesOptions<Provider>): Promise<Provider> {
	await reclaimRuntimes({ token, folder, request })
	return recordRuntimeOwnership(provider, folder)
}

async function reclaimRuntimes({
	token,
	folder,
	request,
}: Omit<RecordOwnedRuntimesOptions<SandboxProvider>, "provider">): Promise<void> {
	// delete each recorded runtime whose process has exited, at any age, and other Health Code runtimes past the age
	const exitedRecords = await readExitedRecords(folder, (name) => repositoryRuntimeName.test(name))
	const exitedRuntimeNames = [...new Set(exitedRecords.map((record) => record.runtimeName))]
	const exitedInspectionIds = new Set(exitedRuntimeNames.map((name) => name.slice(runtimePrefix.length)))
	try {
		await reconcileSandboxes({
			prefix: runtimePrefix,
			token,
			liveInspectionIds: new Set(),
			finishedInspectionIds: exitedInspectionIds,
			createdBefore: Date.now() - staleRuntimeAgeMs,
			firstSeen: new Map(),
			fetch: request,
		})
	} catch (error) {
		// name the recorded runtimes still awaiting deletion, and keep their records for the next start
		const isCleanupFailure =
			error instanceof InspectionError && (error.code === "cleanup-failed" || error.code === "cleanup-inventory")
		if (!isCleanupFailure) {
			throw error
		}
		const names = exitedRuntimeNames.length ? exitedRuntimeNames.join(", ") : `the ${runtimePrefix}… sandboxes`
		throw new UserError(`Sandbox cleanup failed. Check ${names} in Runta and retry.`)
	}

	// retire each record once its runtime is gone
	for (const record of exitedRecords) {
		await rm(join(folder, record.file), { force: true })
	}
}

// record each repository runtime before its create request and retire the record once deletion is confirmed
function recordRuntimeOwnership<Provider extends SandboxProvider>(provider: Provider, folder: string): Provider {
	// name the record of a runtime this process owns
	const toRecordPath = (name: string): string => {
		if (!repositoryRuntimeName.test(name)) {
			throw new Error("Invalid repository runtime name")
		}
		return toOwnerRecordPath({ folder, runtimeName: name })
	}

	// write the record before the create request
	return {
		...provider,
		async createSandbox(name, operation): Promise<Sandbox> {
			await writeOwnerRecord(toRecordPath(name))
			return provider.createSandbox(name, operation)
		},
		async destroySandbox(sandbox, operation): Promise<void> {
			await provider.destroySandbox(sandbox, operation)
			await rm(toRecordPath(sandbox.id), { force: true })
		},
	}
}
