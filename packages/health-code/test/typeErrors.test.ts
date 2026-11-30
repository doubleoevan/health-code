import assert from "node:assert/strict"
import { test } from "node:test"
import { confirmAgainstBaseline, excludeBaselineFailures, isComparable } from "../src/checks/confirmCheck.ts"
import { readTypeErrors } from "../src/checks/readTypeErrors.ts"
import type { CheckResult } from "../src/contracts.ts"

const known = "src/a.ts(20,24): error TS2322: Type 'x' is not assignable.\n  Type 'final' is not assignable.\n"

function failed(output: string): CheckResult {
	return { status: "failed", evidence: [], failingTests: readTypeErrors(output) }
}

test("compiler errors keep their identity when lines move", () => {
	assert.deepEqual(readTypeErrors(known), [
		{ workspace: ".", file: "src/a.ts", name: "TS2322: Type 'x' is not assignable." },
	])
	assert.deepEqual(readTypeErrors(known), readTypeErrors(known.replace("20,24", "31,2")))

	// count repeated messages and leave unidentified output opaque
	assert.equal(readTypeErrors(known + known).length, 2)
	assert.notDeepEqual(readTypeErrors(known + known)[0], readTypeErrors(known + known)[1])
	assert.deepEqual(readTypeErrors(`${known}error TS5023: Unknown compiler option.\n`), [])
})

test("a type error keeps its identity when the compiler reorders a union", () => {
	const older = `src/a.ts(1,1): error TS2322: Type '"complete" | "final"' is not assignable to type '"complete" | "budget"'.\n`
	const newer = `src/a.ts(1,1): error TS2322: Type '"final" | "complete"' is not assignable to type '"budget" | "complete"'.\n`
	assert.deepEqual(readTypeErrors(older), readTypeErrors(newer))

	// leave a union nested in a larger type as written
	const nested = "src/a.ts(1,1): error TS2322: Type '{ a: string | number; }' is not assignable.\n"
	assert.equal(readTypeErrors(nested)[0]?.name, "TS2322: Type '{ a: string | number; }' is not assignable.")
})

test("existing type errors permit a comparison and new ones fail", async () => {
	const baseline = failed(known)
	assert.equal(isComparable(baseline), true)
	assert.equal(isComparable(failed("crashed")), false)
	assert.equal(excludeBaselineFailures(failed(known), baseline).status, "passed")

	// report a new error and a second copy of a known message
	for (const output of [`${known}src/b.ts(1,1): error TS2304: Cannot find name 'b'.\n`, known + known, "crashed"]) {
		assert.equal(excludeBaselineFailures(failed(output), baseline).status, "failed")
	}
	const confirmed = await confirmAgainstBaseline(failed(known + known), baseline, async () => failed(known + known))
	assert.equal(confirmed.status, "failed")
	assert.equal(confirmed.status === "failed" && confirmed.failingTests.length, 1)
})
