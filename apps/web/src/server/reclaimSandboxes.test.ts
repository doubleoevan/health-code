import { expect, test } from "bun:test"
import { SandboxSweeps } from "./reclaimSandboxes.ts"
import { createReplaySource } from "./replayInspection.ts"
import { InspectionStore } from "./storeInspections.ts"

test("a sweep whose finished Inspection lookup fails still lets the next sweep run", async () => {
	// count the runtime inventories the source takes
	const store = new InspectionStore(":memory:")
	let recoverCount = 0
	const source = {
		...createReplaySource(async () => {}),
		recover: async (): Promise<number> => {
			recoverCount++
			return 0
		},
	}
	const sweeps = new SandboxSweeps({ store, source, readLifecycle: () => 1, onInventoryChecked: () => {} })

	// fail the lookup once, as a SQLite error would
	const finishedLibraryIds = store.finishedLibraryIds.bind(store)
	store.finishedLibraryIds = (): Set<string> => {
		store.finishedLibraryIds = finishedLibraryIds
		throw new Error("database is locked")
	}
	await sweeps.sweep()
	expect(sweeps.isInventoryHealthy).toBe(false)
	expect(recoverCount).toBe(0)

	// check that the next sweep takes a runtime inventory and reopens paid work
	await sweeps.sweep()
	expect(recoverCount).toBe(1)
	expect(sweeps.isInventoryHealthy).toBe(true)
	store.database.close()
})

test("a cleanup request during a sweep runs one more sweep that reopens paid work", async () => {
	// hold each runtime inventory until the test answers it
	const store = new InspectionStore(":memory:")
	const inventories: PromiseWithResolvers<number>[] = []
	const source = {
		...createReplaySource(async () => {}),
		recover: (): Promise<number> => {
			const inventory = Promise.withResolvers<number>()
			inventories.push(inventory)
			return inventory.promise
		},
	}
	const sweeps = new SandboxSweeps({ store, source, readLifecycle: () => 1, onInventoryChecked: () => {} })

	// fail an Inspection with an open runtime while a sweep is in flight, then ask for cleanup
	const firstSweep = sweeps.sweep()
	await Bun.sleep(1)
	sweeps.invalidate()
	await sweeps.sweep()

	// check that the first sweep's inventory is discarded and a second sweep confirms the inventory
	inventories[0]?.resolve(0)
	await Bun.sleep(1)
	expect(inventories.length).toBe(2)
	expect(sweeps.isInventoryHealthy).toBe(false)

	// check that the second inventory restores a healthy inventory
	inventories[1]?.resolve(0)
	await firstSweep
	expect(sweeps.isInventoryHealthy).toBe(true)
	store.database.close()
})

test("a failed interruption of the previous process's builds is retried once and not repeated by a later start", async () => {
	// fail the first interruption, as a locked database would
	const store = new InspectionStore(":memory:")
	let interruptCount = 0
	store.upgradeMenus.interrupt = (): void => {
		interruptCount++
		if (interruptCount === 1) {
			throw new Error("database is locked")
		}
	}

	// sweep with a replay source that recovers nothing
	const source = { ...createReplaySource(async () => {}), recover: async (): Promise<number> => 0 }
	const sweeps = new SandboxSweeps({ store, source, readLifecycle: () => 1, onInventoryChecked: () => {} })

	// check that the startup sweep retries the interruption instead of rejecting
	await sweeps.recoverAtStartup(1, async () => {})
	expect(interruptCount).toBe(2)

	// check that a second start in the same process leaves this process's builds alone
	await sweeps.recoverAtStartup(1, async () => {})
	expect(interruptCount).toBe(2)
	store.database.close()
})
