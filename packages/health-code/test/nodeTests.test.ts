import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { collectJsonInventory } from "../guest/collectTestInventory.ts"
import { reporterArguments, reporterEnvironment } from "../guest/readTestReport.ts"
import { type ResolvedTestCommand, resolveTestCommand, type TestRunner } from "../guest/resolveTestCommand.ts"
import { spawnTests } from "../guest/runTestScripts.ts"
import { guestFailureReasons } from "../src/guestFailureReasons.ts"
import { createMonorepo, readMergedReport } from "./createMonorepo.ts"

const reporter = fileURLToPath(new URL("../guest/nodeTestReporter.ts", import.meta.url))
const project = fileURLToPath(new URL("../guest/project.ts", import.meta.url))

test("Node's test runner reports nested, skipped and failing cases and unloadable files", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "health-code-node-tests-")))
	try {
		// cover each outcome in one file and a load error in another
		writeFileSync(
			join(directory, "cases.test.mjs"),
			`import { describe, it, test } from "node:test"
describe("outer", () => {
	it("passes", () => {})
	it("fails", () => { throw new Error("broken") })
	it.skip("skips", () => {})
	it.todo("later")
})
test("parent", async (context) => { await context.test("child", () => {}) })
`,
		)
		writeFileSync(join(directory, "crash.test.mjs"), 'import "./missing.mjs"\n')

		// run outside the current test runner's context
		const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ...env } = process.env
		const run = spawnSync("node", ["--test", `--test-reporter=${reporter}`, "cases.test.mjs", "crash.test.mjs"], {
			cwd: directory,
			encoding: "utf8",
			env,
		})
		const inventory = collectJsonInventory(run.stdout, directory)

		// keep the suite path apart from the case title
		assert.deepEqual(inventory.counts, { passed: 3, failed: 1, skipped: 1, todo: 1 })
		assert.deepEqual(
			inventory.cases.map(({ name, status }) => [name, status]),
			[
				['["outer","passes"]', "passed"],
				['["outer","fails"]', "failed"],
				['["outer","skips"]', "skipped"],
				['["outer","later"]', "todo"],
				['["parent","child"]', "passed"],
				["parent", "passed"],
			],
		)
		assert.deepEqual(
			inventory.testFileErrors.map(({ file }) => file),
			["crash.test.mjs"],
		)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

// one runner command reached through each recognized wrapper
const recognized: [Record<string, string>, Partial<ResolvedTestCommand>][] = [
	[{ test: "node --test" }, { runner: "node", npmScriptDepth: 0 }],
	[{ test: "tsx --test server/*.test.ts packages/ui/src/*.test.tsx" }, { runner: "node" }],
	[{ test: "node --import tsx --test --test-concurrency=1 src/a.test.ts" }, { runner: "node" }],
	[{ test: "NODE_ENV=test node --test" }, { runner: "node", command: "node --test" }],
	[{ test: "CI=1 TZ=UTC jest" }, { runner: "jest", command: "jest" }],
	[{ test: "NODE_OPTIONS=--max-old-space-size=4096 vitest run" }, { runner: "vitest" }],
	[{ test: "cross-env NODE_ENV=test vitest" }, { runner: "vitest", command: "vitest" }],
	[{ test: "env NODE_ENV=test jest" }, { runner: "jest", command: "jest" }],
	[{ test: "dotenv -e .env.test -e .env -- jest" }, { runner: "jest", command: "jest" }],
	[{ test: "dotenv -- vitest run" }, { runner: "vitest", command: "vitest run" }],
	[{ test: "npx vitest run" }, { runner: "vitest", command: "vitest run" }],
	[{ test: "bunx vitest" }, { runner: "vitest" }],
	[{ test: "pnpm exec jest" }, { runner: "jest", command: "jest" }],
	[{ test: "yarn jest" }, { runner: "jest", command: "jest" }],
	[
		{ test: "npm run unit", unit: "jest" },
		{ runner: "jest", npmScriptDepth: 1 },
	],
	[
		{ test: "npm run unit", unit: "npm run vitest", vitest: "vitest run" },
		{ runner: "vitest", npmScriptDepth: 2 },
	],
	[
		{ test: "pnpm unit", unit: "bun test" },
		{ runner: "bun", npmScriptDepth: 0 },
	],
	[
		{ test: "pnpm run unit", unit: "jest" },
		{ runner: "jest", npmScriptDepth: 0 },
	],
	[{ test: "yarn run unit", unit: "jest" }, { runner: "jest" }],
	[{ test: "yarn unit", unit: "jest" }, { runner: "jest" }],
	[
		{ test: "bun run unit", unit: "bun test ./src" },
		{ runner: "bun", command: "bun test ./src" },
	],
	[
		{ test: "npm run a", a: "npm run b", b: "npm run c", c: "jest" },
		{ runner: "jest", npmScriptDepth: 3 },
	],
	[{ test: "bun run build && bun test ./scripts ./apps" }, { runner: "bun", command: "bun test ./scripts ./apps" }],
	[{ test: "tsc && vitest run" }, { runner: "vitest" }],
	[{ test: "build; jest" }, { runner: "jest", command: "jest" }],
	[{ test: "npm run check && tsx --test 'src/**/*.test.ts'" }, { runner: "node" }],
	[{ test: "jest | tee test.log" }, { runner: "jest", scriptWithoutPipe: "jest" }],
	[{ test: "tsc && jest --ci | tee logs/test.log" }, { runner: "jest", scriptWithoutPipe: "tsc && jest --ci" }],
]

// the workspace runners read as each workspace's own test script
const workspaceForms = [
	"turbo run test",
	"turbo test",
	"pnpm -r test",
	"pnpm -r run test",
	"npm test --workspaces",
	"yarn workspaces foreach run test",
]

// the scripts read by exit status only
const exitOnly: Record<string, string>[] = [
	{},
	{ test: "" },
	{ test: "tsx src/run.ts" },
	{ test: "jest | grep -v warning" },
	{ test: "jest || true" },
	{ test: "jest &" },
	{ test: "jest > test.log" },
	{ test: "jest $JEST_ARGS" },
	{ test: "jest `cat args`" },
	{ test: "build\njest" },
	{ test: "nx run-many -t test" },
	{ test: "pnpm --filter web test" },
	{ test: "turbo run test --filter=web" },
	{ test: "jest --json" },
	{ test: "vitest --reporter=dot" },
	{ test: "jest --outputFile=out.json" },
	{ test: "node --test --test-reporter=dot" },
	{ test: "node --test --watch" },
	{ test: "node --test --import ./setup.mjs" },
	{ test: "node --test; echo done" },
	{ test: "bun test && bun run lint" },
	{ test: "NODE_OPTIONS=--require=./setup.cjs jest" },
	{ test: "NODE_OPTIONS=--import=tsx vitest" },
	{ test: "NODE_OPTIONS=--loader=ts-node/esm jest" },
	{ test: "NODE_OPTIONS=-r ./setup.cjs jest" },
	{ test: "NODE_OPTIONS='--import=./x.js' jest" },
	{ test: 'NODE_OPTIONS="--require=./x.js" vitest run' },
	{ test: "NODE_OPTIONS='-r=./x.js' jest" },
	{ test: 'NODE_OPTIONS="--max-old-space-size=4096 --import=./x.js" jest' },
	{ test: "NODE_OPTIONS='--max-old-space-size=4096 -r ./x.js' vitest run" },
	{ test: 'NODE_OPTIONS="--max-old-space-size=4096 X=1" jest' },
	{ test: "NODE_OPTIONS=--experimental-loader=./x.mjs jest" },
	{ test: "NODE_OPTIONS=--max-old-space-size=4096 node --test" },
	{ test: "dotenv -e .env jest" },
	{ test: "npx --yes jest" },
	{ test: "npm run unit", unit: "npm test" },
	{ test: "npm run a", a: "npm run b", b: "npm run c", c: "npm run d", d: "jest" },
	{ test: "npm run unit", unit: "jest | tee test.log" },
	{ test: "npm run unit | tee test.log", unit: "jest" },
	{ test: "npm run missing" },
]

test("a test script behind a recognized wrapper resolves to its runner", () => {
	for (const [scripts, expected] of recognized) {
		const command = resolveTestCommand(scripts)
		assert.deepEqual({ ...command, ...expected }, command, JSON.stringify(scripts))
		assert.equal(command.kind, "runner", JSON.stringify(scripts))
	}

	// resolve each workspace form to the workspaces
	for (const script of workspaceForms) {
		assert.deepEqual(resolveTestCommand({ test: script }), { kind: "workspaces" }, script)
	}
})

test("a test script outside the recognized wrappers keeps its exit status", () => {
	for (const scripts of exitOnly) {
		assert.deepEqual(resolveTestCommand(scripts), { kind: "exit" }, JSON.stringify(scripts))
	}

	// add no reporter to a script read by exit status
	assert.deepEqual(reporterArguments({ kind: "exit" }), [])
	assert.deepEqual(reporterEnvironment({ kind: "workspaces" }), {})
})

test("each runner receives its own reporter", () => {
	const runner = (name: TestRunner): ResolvedTestCommand => ({
		kind: "runner",
		runner: name,
		command: name,
		npmScriptDepth: 0,
	})
	assert.deepEqual(reporterArguments(runner("bun"), "/report"), ["--reporter=junit", "--reporter-outfile=/report"])
	assert.deepEqual(reporterArguments(runner("jest"), "/report"), ["--json", "--outputFile=/report", "--runInBand"])
	assert.deepEqual(reporterArguments(runner("vitest"), "/report"), ["--run", "--reporter=json", "--outputFile=/report"])

	// give Node's runner its reporter through the environment
	assert.deepEqual(reporterArguments(runner("node")), [])
	assert.deepEqual(reporterEnvironment(runner("vitest")), {})
	assert.match(reporterEnvironment(runner("node"), "/inspection-report").NODE_OPTIONS ?? "", /=\/inspection-report$/)
})

test("the test command passes the reporter through nested npm scripts and keeps the runner's status behind tee", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "health-code-test-command-")))
	try {
		// record the runner's arguments and fail with a status tee would hide
		mkdirSync(join(directory, "node_modules/.bin"), { recursive: true })
		writeFileSync(join(directory, "node_modules/.bin/jest"), '#!/bin/sh\necho "$@" > jest-arguments\nexit 3\n', {
			mode: 0o755,
		})
		writeFileSync(join(directory, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }))
		const run = (scripts: Record<string, string>): number | null => {
			writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "fixture", scripts }))
			return spawnSync(process.execPath, [project, "tests"], { cwd: directory, encoding: "utf8" }).status
		}

		// reach the runner through two npm scripts
		assert.notEqual(run({ test: "npm run unit", unit: "npm run jest", jest: "jest" }), 0)
		const reported = readFileSync(join(directory, "jest-arguments"), "utf8").trim()
		assert.equal(reported, "--json --outputFile=.health-code/test-results --runInBand")

		// drop the pipe into tee
		assert.equal(run({ test: "jest --ci | tee test.log" }), 3)
		assert.equal(readFileSync(join(directory, "jest-arguments"), "utf8").trim(), `--ci ${reported}`)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("a turbo monorepo runs each workspace's test script and reports both workspaces' cases", () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// give two workspaces their own bun test scripts, one with a failing case
		const bunTest = (cases: string): string => `import { expect, test } from "bun:test"\n${cases}\n`
		write("packages/alpha/package.json", JSON.stringify({ name: "alpha", scripts: { test: "bun test" } }))
		write(
			"packages/alpha/alpha.test.ts",
			bunTest('test("adds", () => expect(1 + 1).toBe(2))\ntest("fails", () => expect(1).toBe(2))'),
		)
		write("packages/beta/package.json", JSON.stringify({ name: "beta", scripts: { test: "bun test" } }))
		write("packages/beta/beta.test.ts", bunTest('test("adds", () => expect(2 + 2).toBe(4))'))

		// run both workspaces without turbo and merge their cases into one inventory
		assert.notEqual(guest("tests").status, 0)
		assert.equal(existsSync(join(directory, "turbo-ran")), false)
		assert.deepEqual(
			readMergedReport(directory).cases.map(({ file, name, status }) => [file, name, status]),
			[
				["packages/alpha/alpha.test.ts", "adds", "passed"],
				["packages/alpha/alpha.test.ts", "fails", "failed"],
				["packages/beta/beta.test.ts", "adds", "passed"],
			],
		)

		// name the failing case in its own workspace
		assert.deepEqual(JSON.parse(String(guest("report").stdout)), {
			complete: true,
			granularity: "case",
			failures: [{ workspace: "packages/alpha", file: "alpha.test.ts", name: "fails" }],
		})

		// keep the exit status, and the workspace runner, when one workspace's script is read by its exit status
		write("packages/beta/package.json", JSON.stringify({ name: "beta", scripts: { test: "bun test || true" } }))
		guest("tests")
		assert.equal(existsSync(join(directory, "turbo-ran")), true)
		assert.equal(JSON.parse(String(guest("report").stdout)).granularity, "exit")
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("the commands a root test script chains before turbo run before each workspace's test script", () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// build at the root through a nested script, and lint with a failure the semicolon ignores
		const writeRoot = (build: string): void =>
			write(
				"package.json",
				JSON.stringify({
					name: "fixture",
					workspaces: ["packages/*"],
					scripts: { build, lint: "exit 1", ci: "bun run lint; turbo run test", test: "bun run build && bun run ci" },
				}),
			)
		writeRoot("touch built")

		// give one workspace a test that needs the build
		write("packages/alpha/package.json", JSON.stringify({ name: "alpha", scripts: { test: "bun test" } }))
		write(
			"packages/alpha/alpha.test.ts",
			'import { expect, test } from "bun:test"\nimport { existsSync } from "node:fs"\ntest("sees the build", () => expect(existsSync("../../built")).toBe(true))\n',
		)

		// check that the build ran before the workspace's tests, without turbo
		const run = guest("tests")
		assert.equal(run.status, 0, run.stderr.slice(-2000))
		assert.equal(existsSync(join(directory, "turbo-ran")), false)
		assert.deepEqual(
			readMergedReport(directory).cases.map(({ name, status }) => [name, status]),
			[["sees the build", "passed"]],
		)

		// check that a failed build ends the tests with its status before any workspace runs
		rmSync(join(directory, "built"))
		writeRoot("exit 4")
		assert.equal(guest("tests").status, 4)
		assert.equal(existsSync(join(directory, ".health-code/test-results")), false)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("the root pretest runs before the workspaces' test scripts and the root posttest after them", () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// give the root pretest and posttest scripts around a workspace runner
		write(
			"package.json",
			JSON.stringify({
				name: "fixture",
				workspaces: ["packages/*"],
				scripts: { pretest: "touch pre", test: "turbo run test", posttest: "touch post" },
			}),
		)

		// give one workspace a test that needs the pretest
		write("packages/alpha/package.json", JSON.stringify({ name: "alpha", scripts: { test: "bun test" } }))
		write(
			"packages/alpha/alpha.test.ts",
			'import { expect, test } from "bun:test"\nimport { existsSync } from "node:fs"\ntest("sees the pretest", () => expect(existsSync("../../pre")).toBe(true))\n',
		)

		// check that both hooks ran around the workspace's passing tests, without turbo
		const run = guest("tests")
		assert.equal(run.status, 0, run.stderr.slice(-2000))
		assert.equal(existsSync(join(directory, "turbo-ran")), false)
		assert.equal(existsSync(join(directory, "post")), true)
		assert.deepEqual(
			readMergedReport(directory).cases.map(({ name, status }) => [name, status]),
			[["sees the pretest", "passed"]],
		)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("a Bun workspace keeps a test file error beside a failed case in the same file", () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// fail one case and throw from a describe block in the same file
		write("packages/alpha/package.json", JSON.stringify({ name: "alpha", scripts: { test: "bun test" } }))
		write(
			"packages/alpha/alpha.test.ts",
			'import { describe, expect, test } from "bun:test"\ntest("fails", () => expect(1).toBe(2))\ndescribe("broken", () => { throw new Error("bad describe") })\n',
		)

		// check that the merged report keeps both the failed case and the file error
		assert.notEqual(guest("tests").status, 0)
		const inventory = readMergedReport(directory)
		assert.deepEqual(
			inventory.cases.map(({ name, status }) => [name, status]),
			[["fails", "failed"]],
		)
		assert.deepEqual(
			inventory.testFileErrors.map(({ file }) => file),
			["packages/alpha/alpha.test.ts"],
		)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

// the workspaces in the parallel run, each with one test that sleeps a second
const sleepingWorkspaceCount = 40
const sleepMs = 1000

test("workspaces run up to the vCPU count at once and merge every case in workspace order", {
	timeout: 120_000,
}, () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// give each workspace one bun test that sleeps
		const names = Array.from({ length: sleepingWorkspaceCount }, (_, index) => `w${String(index).padStart(2, "0")}`)
		for (const name of names) {
			write(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { test: "bun test" } }))
			write(
				`packages/${name}/${name}.test.ts`,
				`import { test } from "bun:test"\ntest("sleeps", () => Bun.sleep(${sleepMs}))\n`,
			)
		}

		// time the run of every workspace
		const startedAt = performance.now()
		assert.equal(guest("tests").status, 0)
		const elapsedMs = performance.now() - startedAt

		// keep every case in workspace order, whichever workspace finished first
		const files = readMergedReport(directory).cases.map(({ file }) => file)
		const expectedFiles = names.map((name) => `packages/${name}/${name}.test.ts`)
		assert.deepEqual(files, expectedFiles)

		// finish in well under half the serial time on the default 4 vCPUs, about a quarter of it. the same ratio brings
		// 300 workspaces at 21 seconds each from 105 serial minutes to about 27, inside the 60-minute default tests limit
		const serialMs = sleepingWorkspaceCount * sleepMs
		if (availableParallelism() >= 4) {
			assert.ok(elapsedMs < serialMs / 2, `${Math.round(elapsedMs)} ms against ${serialMs} ms serial`)
		}

		// empty the merged report and print the fixed reason when one workspace's runner writes no report
		write("node_modules/.bin/jest", "#!/bin/sh\nexit 0\n", 0o755)
		write("packages/w00/package.json", JSON.stringify({ name: "w00", scripts: { test: "jest" } }))
		const failedRun = guest("tests")

		// print the reason after every running workspace's own stderr
		assert.equal(failedRun.status, 1)
		assert.equal(failedRun.stderr.trim().split("\n").at(-1), guestFailureReasons.unusableWorkspaceReport)
		assert.equal(readFileSync(join(directory, ".health-code/test-results"), "utf8"), "")
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("a workspace's stderr reaches the caller as a bounded tail that still holds Bun's totals", () => {
	const { directory, write, guest } = createMonorepo()
	try {
		// print 12 MiB of stderr from one workspace's test before Bun prints its totals. write it synchronously, since
		// Bun's buffered stderr drops and reorders writes behind a slow reader
		const loudTest =
			'test("speaks", () => {\n\tfor (let i = 0; i < 12 * 1024; i++) writeSync(2, "x".repeat(1023) + "\\n")\n})'
		write("packages/loud/package.json", JSON.stringify({ name: "loud", scripts: { test: "bun test" } }))
		write(
			"packages/loud/loud.test.ts",
			`import { writeSync } from "node:fs"\nimport { test } from "bun:test"\n${loudTest}\n`,
		)
		write("packages/quiet/package.json", JSON.stringify({ name: "quiet", scripts: { test: "bun test" } }))
		write("packages/quiet/quiet.test.ts", 'import { test } from "bun:test"\ntest("listens", () => {})\n')

		// read both workspaces' cases, and echo at most 16 KiB of each workspace's stderr
		const run = guest("tests")
		assert.equal(run.status, 0, run.stderr.slice(-2000))
		assert.ok(run.stderr.length <= 2 * 16 * 1024, `${run.stderr.length} characters of stderr`)
		assert.deepEqual(
			readMergedReport(directory).cases.map(({ file, status }) => [file, status]),
			[
				["packages/loud/loud.test.ts", "passed"],
				["packages/quiet/quiet.test.ts", "passed"],
			],
		)
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

test("a test process keeps only the tail of its stderr, cut at a line", async () => {
	// print 2 MiB of numbered stderr lines and 2 MiB of stdout
	const script = [
		"for (let i = 0; i < 2048; i++) process.stderr.write(String(i).padStart(1023, '0') + '\\n')",
		"process.stdout.write('y'.repeat(2 * 1024 * 1024))",
	].join("\n")
	const run = await spawnTests({ argv: [process.execPath, "-e", script], stdout: "ignore", maxStderrBytes: 64 * 1024 })

	// keep the last whole lines within the bound
	assert.equal(run.status, 0)
	assert.ok(run.stderr.length <= 64 * 1024)
	const lines = run.stderr.trimEnd().split("\n")
	assert.equal(lines.at(-1), "2047".padStart(1023, "0"))
	assert.ok(lines.every((line) => line.length === 1023))
})
