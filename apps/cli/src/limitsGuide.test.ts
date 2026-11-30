import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { type LimitSetting, limitSettings } from "health-code"

const guide = readFileSync(new URL("../README.md", import.meta.url), "utf8")

// read one section of the guide, from its heading to the next
function readSection(heading: string): string {
	const start = guide.indexOf(`\n## ${heading}\n`)
	assert.ok(start >= 0, `the guide has no ${heading} section`)
	const end = guide.indexOf("\n## ", start + 1)
	return guide.slice(start, end < 0 ? undefined : end)
}

// find the limit a setting sets, and read a table number in that setting's own unit
const toLimit = (name = ""): LimitSetting | undefined =>
	Object.values<LimitSetting>(limitSettings).find((limit) => limit.setting === name)
const toNumber = (text = ""): number => Number(text.replaceAll(",", ""))

test("the CI guide's limits table holds the settings reader's defaults and limit ceilings", () => {
	const rows = [...readSection("Limits").matchAll(/^\| `(HEALTH_CODE_\w+)` \| ([\d.,]+) \| ([\d.,]+) \|/gm)]
	assert.equal(rows.length, 15)

	// compare each row with the first limit that setting sets
	for (const [, name, defaultText, ceilingText] of rows) {
		const limit = toLimit(name)
		assert.ok(limit, `${name} sets no limit`)
		const scale = limit.settingScale ?? 1
		assert.deepEqual(
			[toNumber(defaultText), toNumber(ceilingText)],
			[limit.defaultValue / scale, limit.ceiling / scale],
		)
	}
})

test("the CI guide's upgrade table names each setting's 1.0.0 default", () => {
	const rows = [...readSection("Upgrading to 1.0.0").matchAll(/^\| `(HEALTH_CODE_\w+)` \| [^|]+ \| ([\d.,]+)/gm)]
	assert.equal(rows.length, 14)

	// compare the 1.0.0 column with the setting's default
	for (const [, name, defaultText] of rows) {
		const limit = toLimit(name)
		assert.ok(limit, `${name} sets no limit`)
		assert.equal(toNumber(defaultText), limit.defaultValue / (limit.settingScale ?? 1))
	}
})
