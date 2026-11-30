import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock, test } from "node:test"
import { createFakeSandboxProvider } from "health-code"
import { recordSpend } from "./recordSpend.ts"

test("the spend file keeps up with the repository runtime's time between model calls", async () => {
	const output = await mkdtemp(join(tmpdir(), "health-code-spend-"))
	const file = join(output, "inspection-spend.json")

	// price a runtime at a dollar a second on a clock the test moves
	mock.timers.enable({ apis: ["setInterval", "Date"] })
	const provider = createFakeSandboxProvider({ commit: "", commands: [] })
	provider.estimateMaxCost = (durationMs) => durationMs / 1000
	const spend = recordSpend({ file, provider })

	// read the first runtime's recorded time
	const readDurationMs = async (): Promise<number> =>
		JSON.parse(await readFile(file, "utf8")).runtimes[0]?.durationMs ?? -1
	try {
		// create the runtime and let the timer write once more
		const sandbox = await spend.provider.createSandbox(`health-code-${crypto.randomUUID()}`, { timeoutMs: 1000 })
		const createdDurationMs = await readDurationMs()
		mock.timers.tick(30_000)
		assert.equal(await readDurationMs(), createdDurationMs + 30_000)

		// end the runtime's time at its confirmed deletion
		await spend.provider.destroySandbox(sandbox, { timeoutMs: 1000 })
		spend.finish()

		// price the recorded time at the provider's rate
		const usage = JSON.parse(await readFile(file, "utf8"))
		assert.deepEqual(
			usage.runtimes.map(({ deleted }: { deleted: boolean }) => deleted),
			[true],
		)
		assert.equal(usage.runtimes[0].upperBoundUsd, usage.runtimes[0].durationMs / 1000)
	} finally {
		spend.finish()
		mock.timers.reset()
		await rm(output, { recursive: true, force: true })
	}
})
