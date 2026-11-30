// the runners whose structured report the Guest reads
export type TestRunner = "bun" | "vitest" | "jest" | "node"

// how the Guest reads a test script: one runner command, each workspace's own test script, or the exit status only
export type ResolvedTestCommand =
	| {
			kind: "runner"
			runner: TestRunner
			command: string

			// the npm scripts between the test script and the runner, and the script without its pipe into tee
			npmScriptDepth: number
			scriptWithoutPipe?: string
	  }
	| {
			kind: "workspaces"

			// the commands the test script chains before the workspace runner, whose status decides whether it runs
			precedingScript?: string
	  }
	| { kind: "exit" }

type Scripts = Readonly<Record<string, unknown>>

const exitOnly: ResolvedTestCommand = { kind: "exit" }
const maxScriptDepth = 3

// the workspace runners read as each workspace's own test script
const workspaceRunners = new Set([
	"turbo run test",
	"turbo test",
	"pnpm -r test",
	"pnpm -r run test",
	"npm test --workspaces",
	"yarn workspaces foreach run test",
])

// the flags that leave Node's reporter and the loaded modules unchanged
const nodeTestFlag = /^--(?:test-(?:concurrency|timeout)=\d+|test-force-exit|experimental-[\w-]+)$/

/**
 * Resolves the runner behind a manifest's test script, through environment prefixes, launchers, chains, a pipe into
 * tee, named scripts and workspace runners.
 */
export function resolveTestCommand(scripts: Scripts | undefined): ResolvedTestCommand {
	return resolveScript({ scripts: scripts ?? {}, name: "test", visitedNames: [], npmScriptDepth: 0, chainPrefixes: [] })
}

// one named script, the scripts already followed to reach it, the npm scripts on the way and the commands chained
// before each script that led to it
type ScriptVisit = {
	scripts: Scripts
	name: string
	visitedNames: string[]
	npmScriptDepth: number
	chainPrefixes: string[]
}

function resolveScript(visit: ScriptVisit): ResolvedTestCommand {
	const { scripts, name, visitedNames } = visit
	const script = scripts[name]

	// read a missing, repeated, too deep or unreadable script by its exit status
	if (
		typeof script !== "string" ||
		visitedNames.includes(name) ||
		visitedNames.length > maxScriptDepth ||
		isExitOnlyScript(script)
	) {
		return exitOnly
	}

	// drop a final pipe into tee at the top level so the runner's own status counts. read any other pipe by its exit status
	const scriptWithoutPipe = /^([^|]*)\|\s*tee\s+[\w./-]+\s*$/.exec(script)?.[1]?.trim()
	const chain = scriptWithoutPipe ?? script
	if (chain.includes("|") || (scriptWithoutPipe !== undefined && visitedNames.length)) {
		return exitOnly
	}

	// read the last command of the chain without its prefixes, and keep the earlier commands with their separator
	const separatorEnd = Math.max(toSeparatorEnd(chain, "&&"), toSeparatorEnd(chain, ";"))
	const chainPrefix = chain.slice(0, separatorEnd).trim()
	const tokens = stripPrefixes(chain.slice(separatorEnd).trim().split(/\s+/), scripts)
	const chainPrefixes = chainPrefix ? [...visit.chainPrefixes, chainPrefix] : visit.chainPrefixes
	return tokens ? resolveTokens(tokens, { ...visit, chainPrefixes }, scriptWithoutPipe) : exitOnly
}

// find where the text after a chain's last separator starts, zero for no separator
function toSeparatorEnd(chain: string, separator: string): number {
	const separatorIndex = chain.lastIndexOf(separator)
	return separatorIndex < 0 ? 0 : separatorIndex + separator.length
}

// keep the exit status for an or-chain, a background job, a redirection, an expansion or a newline
function isExitOnlyScript(script: string): boolean {
	return script.includes("||") || /[&<>`$\n\\]/.test(script.replaceAll("&&", ";"))
}

// read a workspace runner, follow a named script or recognize the runner. a dropped pipe is kept only before a runner
function resolveTokens(
	tokens: string[],
	visit: ScriptVisit,
	scriptWithoutPipe: string | undefined,
): ResolvedTestCommand {
	const command = tokens.join(" ")
	if (workspaceRunners.has(command)) {
		return scriptWithoutPipe ? exitOnly : toWorkspacesCommand(visit.chainPrefixes)
	}

	// follow a named script, counting each npm script for the extra separator npm needs
	const namedScript = toNamedScript(tokens, visit.scripts)
	if (namedScript) {
		const nextVisit = { ...visit, name: namedScript.name, visitedNames: [...visit.visitedNames, visit.name] }
		const npmScriptDepth = visit.npmScriptDepth + Number(namedScript.manager === "npm")
		return scriptWithoutPipe ? exitOnly : resolveScript({ ...nextVisit, npmScriptDepth })
	}

	// recognize the runner, unless the script already chooses its own reporter
	const runner = toRunner(tokens)
	if (!runner || tokens.some((token) => /^--(?:reporter|json|outputFile|test-reporter)\b/.test(token))) {
		return exitOnly
	}
	return {
		kind: "runner",
		runner,
		command,
		npmScriptDepth: visit.npmScriptDepth,
		...(scriptWithoutPipe && { scriptWithoutPipe }),
	}
}

// read the workspaces, with the commands chained before the runner nested as the scripts that hold them run them
function toWorkspacesCommand(chainPrefixes: string[]): ResolvedTestCommand {
	if (!chainPrefixes.length) {
		return { kind: "workspaces" }
	}
	const precedingScript = chainPrefixes.reduceRight(
		(innerScript, chainPrefix) => `${chainPrefix} { ${innerScript}; }`,
		"true",
	)
	return { kind: "workspaces", precedingScript }
}

// remove environment assignments, cross-env, env, dotenv and the package launchers in front of a command
function stripPrefixes(tokens: string[], scripts: Scripts): string[] | undefined {
	let rest = tokens
	let prefixLength = toPrefixLength(rest, scripts)
	while (prefixLength) {
		rest = rest.slice(prefixLength)
		prefixLength = toPrefixLength(rest, scripts)
	}

	// read the script by its exit status when a prefix cannot be read
	return prefixLength === undefined ? undefined : rest
}

// count the words of the first prefix, zero for none. undefined reads the script by its exit status
function toPrefixLength(tokens: string[], scripts: Scripts): number | undefined {
	const [first = "", second = ""] = tokens

	// keep an assignment's value for the runner. read the exit status when NODE_OPTIONS loads code, replaces the
	// reporter or holds a quoted value with a space the word split cannot read
	if (/^[A-Za-z_]\w*=\S*$/.test(first)) {
		const isLoader = /(?:^|[\s='"])(?:--require|--import|--(?:experimental-)?loader|-r)\b/.test(first)
		const isSplitQuote = (first.match(/["']/g)?.length ?? 0) % 2 === 1
		const isExitOnlyOption =
			first.startsWith("NODE_OPTIONS=") && (isLoader || isSplitQuote || tokens.includes("--test"))
		return isExitOnlyOption ? undefined : 1
	}

	// strip a launcher whose next word is a command, not a flag
	if (["cross-env", "env", "npx", "bunx"].includes(first) && !second.startsWith("-")) {
		return 1
	}
	if (first === "pnpm" && second === "exec") {
		return 2
	}

	// strip yarn in front of a binary, and dotenv with its files
	if (first === "yarn" && isYarnBinary(second, scripts)) {
		return 1
	}
	return first === "dotenv" ? toDotenvLength(tokens) : 0
}

// count dotenv with its files and the separator that ends its options
function toDotenvLength(tokens: string[]): number | undefined {
	const end = tokens.indexOf("--")
	const options = tokens.slice(1, end)
	const hasFilesOnly = options.every((option, index) => (index % 2 ? !option.startsWith("-") : option === "-e"))
	return end < 0 || options.length % 2 || !hasFilesOnly ? undefined : end + 1
}

// yarn runs a binary directly when no script, command or workspace runner has that name
function isYarnBinary(name: string, scripts: Scripts): boolean {
	return /^[\w@][\w./@-]*$/.test(name) && !(name in scripts) && !["run", "workspaces", "exec", "test"].includes(name)
}

// read `npm run <name>`, `npm test`, `pnpm [run] <name>`, `yarn [run] <name>` and `bun run <name>`
function toNamedScript(tokens: string[], scripts: Scripts): { manager: string; name: string } | undefined {
	const [manager = "", first = "", second, ...rest] = tokens
	if (rest.length || !["npm", "pnpm", "yarn", "bun"].includes(manager)) {
		return
	}

	// take the script name after run, or npm's test command
	if (first === "run" && second && !second.startsWith("-")) {
		return { manager, name: second }
	}
	if (second === undefined && manager === "npm" && first === "test") {
		return { manager, name: "test" }
	}

	// take the bare script name pnpm and yarn accept
	const isBareName = second === undefined && (manager === "pnpm" || manager === "yarn") && first in scripts
	return isBareName ? { manager, name: first } : undefined
}

// name the runner a command starts, with only plain arguments after it
function toRunner(tokens: string[]): TestRunner | undefined {
	const command = tokens.join(" ")
	const runners: [TestRunner, RegExp][] = [
		["bun", /^bun test(?:\s+[\w./=-]+)*$/],
		["vitest", /^vitest(?: run)?(?:\s+[\w./=-]+)*$/],
		["jest", /^jest(?:\s+[\w./=-]+)*$/],
	]
	const matchedRunner = runners.find(([, pattern]) => pattern.test(command))?.[0]
	return matchedRunner ?? (isNodeTestCommand(command) ? "node" : undefined)
}

// accept Node's test runner directly or through tsx, with known flags and test file patterns
function isNodeTestCommand(command: string): boolean {
	const [runner, ...args] = command.replace(/\s--import(?:=|\s+)tsx(?=\s)/, "").split(/\s+/)
	return (
		(runner === "tsx" || runner === "node") &&
		args.includes("--test") &&
		args.every((arg) => arg === "--test" || nodeTestFlag.test(arg) || /^["']?[\w.@*][\w./@*-]*["']?$/.test(arg))
	)
}
