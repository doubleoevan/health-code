import { setTimeout as delay } from "node:timers/promises"
import { ApiError } from "@runta/runta-sdk"
import { bounded, checkOperation } from "../boundOperation.ts"
import type { Operation, Sandbox } from "../contracts.ts"
import { builtInLimits } from "../limitSettings.ts"
import type { SandboxRuntimeState } from "./executeCommand.ts"
import { type Runtime, toProviderError } from "./requestRuntime.ts"

// the allocations a provider tracks by inspection identity, and how it finds a runtime by sandbox ID
export type SandboxAllocations = {
	instances: Map<string, SandboxRuntimeState>
	creating: Map<string, Promise<Runtime>>
	owned: Set<string>
	getRuntime: (sandboxId: string) => Promise<Runtime>
}

/**
 * Creates the deletion of the provider's own sandboxes. It shares an in-flight deletion of the same sandbox.
 */
export function createSandboxDeletion(
	allocations: SandboxAllocations,
): (sandbox: Sandbox, operation: Operation) => Promise<void> {
	const { instances, creating, owned } = allocations
	const deletions = new Map<string, Promise<void>>()
	function destroy(sandbox: Sandbox, operation: Operation): Promise<void> {
		// share in-flight deletion requests for the same sandbox
		const pending = deletions.get(sandbox.id)
		if (pending) {
			return pending
		}
		const deletion = deleteAllocation(sandbox, operation).finally(() => deletions.delete(sandbox.id))
		deletions.set(sandbox.id, deletion)
		return deletion
	}

	// delete only allocations owned by this provider
	async function deleteAllocation(sandbox: Sandbox, operation: Operation): Promise<void> {
		if (!owned.has(sandbox.id)) {
			return
		}
		try {
			await bounded((signal) => deleteWithRetries(sandbox, signal), operation)
		} catch (error) {
			// retry cleanup after an allocation that outlives its caller
			const pending = creating.get(sandbox.id)
			if (pending) {
				void pending
					.then(() =>
						bounded((signal) => deleteWithRetries(sandbox, signal), { timeoutMs: builtInLimits.sandboxDeleteMs }),
					)
					.catch(() => undefined)
			}

			// propagate the failed deletion while its deferred retry waits
			throw error
		}
	}

	// wait for pending creation before resolving the runtime by name
	async function resolveAllocation(sandbox: Sandbox): Promise<Runtime> {
		const pending = creating.get(sandbox.id)
		if (pending) {
			await pending.catch(() => undefined)
		}
		return instances.get(sandbox.id)?.runtime ?? (await allocations.getRuntime(sandbox.id))
	}

	// accept a missing runtime as evidence of a completed deletion
	function isDeletedInstance(sandbox: Sandbox, error: unknown): boolean {
		return error instanceof ApiError && error.statusCode === 404 && instances.has(sandbox.id)
	}
	async function deleteWithRetries(sandbox: Sandbox, signal: AbortSignal): Promise<void> {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				// check cancellation before and after resolving the allocation
				checkOperation(signal)
				const runtime = await resolveAllocation(sandbox)
				checkOperation(signal)
				await runtime.delete()
				owned.delete(sandbox.id)
				instances.delete(sandbox.id)
				return
			} catch (error) {
				// clear ownership when the provider confirms deletion
				if (!owned.has(sandbox.id) || isDeletedInstance(sandbox, error)) {
					owned.delete(sandbox.id)
					instances.delete(sandbox.id)
					return
				}
				if (attempt === 2) {
					// propagate the terminal deletion error after bounded retries
					throw toProviderError(error)
				}
				await delay(1000 * (attempt + 1), undefined, { signal })
			}
		}
	}
	return destroy
}
