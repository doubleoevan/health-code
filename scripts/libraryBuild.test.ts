import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

type Manifest = { scripts: Record<string, string> }

const readScripts = (path: string): Record<string, string> =>
	(JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Manifest).scripts

test("every command that runs the library from its build rebuilds it first", () => {
	const rootScripts = readScripts("../package.json")
	const webScripts = readScripts("../apps/web/package.json")

	// require a library build first. a stale dist runs an older engine and Guest bundle
	for (const script of [rootScripts.inspect, rootScripts["test:provider"]]) {
		expect(script).toStartWith("bun run --cwd packages/health-code build && ")
	}
	for (const script of [webScripts.dev, webScripts.replay]) {
		expect(script).toStartWith("bun run --cwd ../../packages/health-code build && ")
	}
})
