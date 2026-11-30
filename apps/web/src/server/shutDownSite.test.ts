import { expect, test } from "bun:test"
import { InspectionError } from "health-code"
import { replayRepositoryUrl } from "../report.ts"
import { Inspections } from "./executeInspection.ts"
import { replay } from "./fixtures/createTestSite.ts"
import { toLaunchLimits } from "./launchLimits.ts"
import { listenForShutdown } from "./shutDownSite.ts"
import { InspectionStore, restartMessage } from "./storeInspections.ts"

test("SIGTERM during an Inspection records it interrupted and settled at its measured spend before the server stops", async () => {
	// end the inspection with its measured usage when its signal aborts
	const store = new InspectionStore(":memory:")
	const usage = {
		runtimes: [
			{ resource: "repository" as const, id: "repository", durationMs: 60_000, upperBoundUsd: 0.5, deleted: true },
		],
		modelCostUsd: 1,
		modelReservedUsd: 0,
		totalUpperBoundUsd: 1.5,
		usageAsOf: new Date().toISOString(),
	}
	const inspections = new Inspections(store, {
		...replay,
		inspect: (_url, _emit, options) =>
			new Promise((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () =>
					reject(Object.assign(new InspectionError("cancelled", "Inspection stopped"), { runtimeUsage: usage })),
				)
			}),
	})

	// admit one inspection at a $25 reservation and let the worker start it
	const id = store.admission.admit({
		key: JSON.stringify(["1", "a".repeat(40)]),
		head: { repositoryId: "1", sizeKiB: 1, revision: "a".repeat(40) },
		now: Date.now(),
		limits: toLaunchLimits({ HEALTH_CODE_DAILY_COST_USD: "50", HEALTH_CODE_MAX_COST_USD: "25" }),
		identity: { visitor: "visitor", network: "network" },
		enqueue: () => store.enqueue(replayRepositoryUrl),
	}).id
	await inspections.start()
	await Bun.sleep(10)
	expect(store.state(id)).toBe("running")

	// stop the server only after the row settles
	const order: string[] = []
	const exited = Promise.withResolvers<number>()
	const settled = (): number | undefined =>
		store.database.query<{ settled: number | null }, [string]>("SELECT settled FROM admissions WHERE id=?").get(id)
			?.settled ?? undefined
	listenForShutdown({
		workers: () => [inspections, inspections],
		server: { stop: () => void order.push(`server stopped at ${settled()}`) },
		exit: exited.resolve,
	})
	process.emit("SIGTERM")
	expect(await exited.promise).toBe(0)
	expect(store.state(id)).toBe("interrupted")
	expect(store.snapshot(id)?.message).toBe(restartMessage)
	expect(order).toEqual(["server stopped at 1500000"])

	// check that the next start after the deploy keeps the settlement instead of charging the full $25 reservation
	const nextStart = new Inspections(store, { ...replay, recover: async () => 0 })
	await nextStart.start()
	expect(nextStart.recovered).toBe(true)
	expect(settled()).toBe(1500000)
	nextStart.stop()
	store.database.close()
})
