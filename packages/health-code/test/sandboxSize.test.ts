import assert from "node:assert/strict"
import { test } from "node:test"
import { createSandboxProvider, readSandboxSize } from "../src/index.ts"

const hour = 3_600_000

test("the repository sandbox defaults to 4 vCPUs and 16 GiB at $0.488 an hour", () => {
	assert.deepEqual(readSandboxSize({}), { vcpus: 4, memoryMib: 16 * 1024 })
	const hourly = createSandboxProvider({ token: "fixture" }).estimateMaxCost(hour)
	assert.ok(Math.abs(hourly - 0.488448) < 1e-9, String(hourly))
})

test("the sandbox provider accepts each end of its range and rejects a value past either end", () => {
	// accept 2 and 16 vCPUs and 4 and 64 GiB
	for (const [vcpus, gib] of [
		[2, 4],
		[16, 64],
	] as const) {
		assert.doesNotThrow(() => createSandboxProvider({ token: "fixture", vcpus, memoryMib: gib * 1024 }))
	}

	// reject 1 and 17 vCPUs and 3 and 65 GiB before any sandbox exists
	for (const vcpus of [1, 17]) {
		assert.throws(() => createSandboxProvider({ token: "fixture", vcpus }), /vCPU/)
	}
	for (const gib of [3, 65]) {
		assert.throws(() => createSandboxProvider({ token: "fixture", memoryMib: gib * 1024 }), /memory/)
	}
})
