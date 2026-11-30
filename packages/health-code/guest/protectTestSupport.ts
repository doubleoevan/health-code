import { posix } from "node:path"
import { parse as parseToml } from "smol-toml"
import { isPackagePath } from "../src/patches/isPackagePath.ts"
import { isSyntax, parseStatements, readPropertyName, type Syntax } from "../src/patches/readSyntax.ts"
import { createTestAliasResolver } from "./createTestAliasResolver.ts"
import { compareAliases, readViteAliases, type ViteAlias } from "./readViteAliases.ts"
import { resolveTestCommand } from "./resolveTestCommand.ts"

const moduleSuffixes = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"]
const sourceFile = /\.[cm]?[jt]sx?$/
const runnerConfig = /(?:^|\/)(?:vitest(?:\.workspace)?|vite|jest)\.config\.[cm]?[jt]s$/
const viteConfig = /(?:^|\/)(?:vitest|vite)\.config\.[cm]?[jt]s$/
const viteOnlyConfig = /(?:^|\/)vite\.config\.[cm]?[jt]s$/

// the Vite settings that readViteAliases checks or that cannot name test setup modules
const buildSettings = ["plugins", "resolve", "server", "preview", "build", "define", "css", "optimizeDeps", "esbuild"]
const supportDirectory =
	/(?:^|\/)(?:__mocks__|__fixtures__|__snapshots__|fixtures|snapshots|test-support|test-utils)(?:\/|\.)/i

// resolve static test configuration without evaluating project code
function configValue(node: unknown, ignoredSettings: string[] = []): unknown {
	if (!isSyntax(node)) {
		throw new Error("Unresolved test configuration")
	}
	if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
		return objectValue(node.properties, ignoredSettings)
	}

	// decode nested arrays and literal configuration values
	if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
		return node.elements.map((element) => configValue(element))
	}
	if (["StringLiteral", "NumericLiteral", "BooleanLiteral", "RegExpLiteral", "NullLiteral"].includes(node.type)) {
		return node.value
	}

	// unwrap a single static defineConfig argument
	if (
		node.type === "CallExpression" &&
		isSyntax(node.callee) &&
		node.callee.name === "defineConfig" &&
		Array.isArray(node.arguments) &&
		node.arguments.length === 1
	) {
		// resolve the wrapped options with the same literal checks
		return configValue(node.arguments[0], ignoredSettings)
	}

	// reject configuration expressions that require execution
	throw new Error("Dynamic test configuration")
}

function readConfig(file: string, text: string): unknown {
	if (file.endsWith("bunfig.toml")) {
		return parseToml(text)
	}

	// read package and json configuration directly
	if (file.endsWith("package.json")) {
		return JSON.parse(text).jest
	}
	if (file.endsWith(".json")) {
		return JSON.parse(text)
	}

	// drop imports whose modules are protected or supplied by the runner
	const isVite = viteConfig.test(file)
	const statements = parseStatements(text).filter(
		(statement) =>
			statement.type !== "ImportDeclaration" ||
			(!isVite && !["vite", "vitest/config", "jest", "jest/config"].includes(statement.source.value)),
	)
	const declaration = statements[0]

	// accept a single default configuration export
	if (statements.length === 1 && declaration?.type === "ExportDefaultDeclaration") {
		return configValue(declaration.declaration, isVite ? buildSettings : [])
	}
	if (
		statements.length === 1 &&
		declaration?.type === "ExpressionStatement" &&
		declaration.expression.type === "AssignmentExpression" &&
		// require a direct assignment to module.exports
		declaration.expression.operator === "=" &&
		declaration.expression.left.type === "MemberExpression" &&
		declaration.expression.left.object.type === "Identifier" &&
		declaration.expression.left.object.name === "module" &&
		declaration.expression.left.property.type === "Identifier" &&
		declaration.expression.left.property.name === "exports"
	) {
		// extract only the assigned static configuration
		return configValue(declaration.expression.right)
	}
	throw new Error("Dynamic test configuration")
}

// require ordinary named fields in configuration objects
function objectValue(fields: Syntax[], ignoredSettings: string[]): Record<string, unknown> {
	const config: Record<string, unknown> = Object.create(null)
	for (const field of fields) {
		const name = readPropertyName(field)
		if (field.type !== "ObjectProperty" || typeof name !== "string") {
			throw new Error("Dynamic test configuration")
		}

		// decode only the settings that can name test modules
		if (!ignoredSettings.includes(name)) {
			config[name] = configValue(field.value)
		}
	}
	return config
}

function setupPaths(config: unknown): string[] {
	if (!config || typeof config !== "object") {
		return []
	}
	const paths: string[] = []
	for (const [key, value] of Object.entries(config)) {
		if (
			[
				"preload",
				"setupFiles",
				"setupFilesAfterEnv",
				"globalSetup",
				"globalTeardown",
				"snapshotSerializers",
				"testEnvironment",
				"testRunner",
				"runner",
				"resolver",
				"reporters",
				"preset",
				"projects",
				"transform",
			].includes(key)
		) {
			// require literal paths for runner modules
			const entries = Array.isArray(value) ? value : [value]
			if (!entries.every((entry) => typeof entry === "string")) {
				throw new Error("Unresolved test runner modules")
			}
			paths.push(...entries)
		} else if (key === "test") {
			// traverse configuration nested under the test key
			paths.push(...setupPaths(value))
		}
	}
	return paths
}

function collectImport(entry: Syntax, paths: string[]): void {
	// collect static import and export source paths
	if (isSyntax(entry.source) && typeof entry.source.value === "string") {
		paths.push(entry.source.value)
	}
	if (
		entry.type === "CallExpression" &&
		isSyntax(entry.callee) &&
		entry.callee.name === "require" &&
		// accept a literal module path in require calls
		Array.isArray(entry.arguments) &&
		typeof entry.arguments[0]?.value === "string"
	) {
		paths.push(entry.arguments[0].value)
	}
}

// walk the parsed tree to collect module dependencies
function moduleImports(text: string): string[] {
	const paths: string[] = []
	function visit(value: unknown): void {
		if (Array.isArray(value)) {
			for (const item of value) {
				visit(item)
			}
		} else if (isSyntax(value)) {
			// follow nested syntax nodes after reading the current import
			collectImport(value, paths)
			for (const child of Object.values(value)) {
				visit(child)
			}
		}
	}

	// return import paths from the complete program
	visit(parseStatements(text))
	return paths
}

export function protectedTestFiles(files: string[], discovered: string[], read: (file: string) => string): Set<string> {
	const known = new Set(files)
	const configured = new Set<string>()
	const edges = new Map<string, string[]>()
	const resolve = (file: string, specifier: string): string | undefined => {
		const path = posix.join(posix.dirname(file), specifier.replace(/^<rootDir>\//, ""))
		return [
			path,
			...moduleSuffixes.flatMap((suffix) => [
				path + suffix,
				path.replace(/\.[cm]?jsx?$/, "") + suffix,
				posix.join(path, "index" + suffix),
			]),
		].find((candidate) => known.has(candidate))
	}

	// resolve configured runner modules against their owning directory
	const aliases = createTestAliasResolver(known, read)
	function collectConfig(file: string, config: unknown): void {
		const rootDir: unknown = config && typeof config === "object" && "rootDir" in config ? config.rootDir : undefined
		const base =
			typeof rootDir === "string"
				? posix.join(posix.dirname(file), rootDir.replace(/^<rootDir>\/?/, ""), "package.json")
				: file

		// resolve each setup module inside the inspected file set
		for (const path of setupPaths(config)) {
			const target = resolve(base, path)
			if (target) {
				configured.add(target)

				// reject external setup modules other than built-in environments
			} else if (!["node", "jsdom"].includes(path)) {
				throw new Error("Unresolved test runner module")
			}
		}
	}

	// protect local modules loaded by a Vite configuration
	const viteAliases: ViteAlias[] = []

	// name the packages that resolve inside the repository
	const workspacePackages = files
		.filter((file) => posix.basename(file) === "package.json")
		.map((file) => ({ file, manifest: JSON.parse(read(file)) as Record<string, unknown> }))
		.filter(({ manifest }) => typeof manifest.name === "string")
	const packageNames = workspacePackages.map(({ manifest }) => String(manifest.name))

	// resolve a workspace package import to its entry file or subpath
	function resolveWorkspaceImport(path: string): string | undefined {
		const owner = workspacePackages.find(({ manifest }) => isPackagePath({ path, dependency: String(manifest.name) }))
		if (!owner) {
			return undefined
		}
		const subpath = path.slice(String(owner.manifest.name).length + 1)
		return resolve(owner.file, `./${subpath || toPackageEntry(owner.manifest)}`)
	}

	// resolve each module the configuration imports
	function collectViteConfig(file: string, text: string): void {
		viteAliases.push(...readViteAliases(file, text))
		for (const path of moduleImports(text)) {
			const locations = path.startsWith(".")
				? [resolve(file, path)]
				: aliases(file, path).map((name) => resolve("package.json", name))
			const target = locations.find((name) => name !== undefined)

			// reject a local module without a known entry file
			const isLocal = path.startsWith(".") || packageNames.some((name) => isPackagePath({ path, dependency: name }))
			if (!target && isLocal) {
				throw new Error("Unresolved test configuration module")
			}

			// keep the loaded module out of source edits
			if (target) {
				configured.add(target)
			}
		}
	}

	// list the files an aliased import can reach
	function resolveViteAlias(file: string, path: string): (string | undefined)[] {
		return viteAliases
			.filter(({ directory }) => directory === "." || file.startsWith(`${directory}/`))
			.sort(compareAliases)
			.filter(({ name }) => path === name || path.startsWith(name.endsWith("/") ? name : `${name}/`))
			.map(({ name, target }) => resolve("package.json", posix.join(target, path.slice(name.length))))
	}

	// restrict configuration reads to known runner entry points
	function collectConfigured(file: string): void {
		if (!runnerConfig.test(file) && !/(?:^|\/)(?:package\.json|bunfig\.toml|jest\.config\.json)$/.test(file)) {
			return
		}

		// read a Vite config as test configuration only under Vitest
		if (viteOnlyConfig.test(file) && !usesVitest) {
			return
		}

		// collect the modules and aliases each configuration names
		const text = read(file)
		if (viteConfig.test(file)) {
			collectViteConfig(file, text)
		}
		collectConfig(file, readConfig(file, text))

		// inspect test command flags declared in package manifests
		if (!file.endsWith("package.json")) {
			return
		}
		collectCommand(file, text)
	}
	function collectCommand(file: string, text: string): void {
		// read the flags in the test script and in the runner command it resolves to
		const scripts = JSON.parse(text).scripts
		const testCommand = resolveTestCommand(scripts)
		const command = [scripts?.test ?? "", testCommand.kind === "runner" ? testCommand.command : ""].join(" ")

		// locate configuration paths passed on the command line
		for (const match of command.matchAll(/(?:^|\s)(?:--config|-c|--preload|--require)(?:=|\s+)([^\s]+)/g)) {
			const name = match[1] ?? ""
			const selected = posix.join(posix.dirname(file), name)
			if (!known.has(selected)) {
				throw new Error("Unresolved test command configuration")
			}
			configured.add(selected)

			// follow config files and register preloaded modules directly
			if (!/^--(?:preload|require)/.test(match[0].trim())) {
				collectConfig(selected, readConfig(selected, read(selected)))
			}
		}
	}

	// collect runner roots and repository module edges
	const usesVitest = files.some((file) => /(?:^|\/)package\.json$/.test(file) && /\bvitest\b/.test(read(file)))
	files.forEach(collectConfigured)
	for (const file of files) {
		if (sourceFile.test(file)) {
			if (supportDirectory.test(file)) {
				configured.add(file)
			}

			// resolve relative and aliased imports against inspected files
			edges.set(
				file,
				moduleImports(read(file)).flatMap((path) => {
					// follow both alias sources when they name different files
					const sources = path.startsWith(".")
						? [[resolve(file, path)]]
						: [
								resolveViteAlias(file, path),
								aliases(file, path).map((name) => resolve("package.json", name)),
								[resolveWorkspaceImport(path)],
							]
					return sources.flatMap((locations) => locations.find((name) => name !== undefined) ?? [])
				}),
			)
		}
	}

	// follow local module edges transitively from the supplied roots
	function reachable(roots: Iterable<string>): Set<string> {
		const seen = new Set(roots)

		// expand the set while visiting newly discovered dependencies
		for (const file of seen) {
			for (const dependency of edges.get(file) ?? []) {
				seen.add(dependency)
			}
		}
		return seen
	}

	// distinguish test-only dependencies from production dependencies
	const testGraph = reachable(discovered)
	const production = reachable(
		[...edges.keys()].filter((file) => !testGraph.has(file) && !configured.has(file) && !runnerConfig.test(file)),
	)
	return new Set([...reachable(configured), ...[...testGraph].filter((file) => !production.has(file))])
}

// read the entry a manifest exports, else its module or main field, else its index
function toPackageEntry(manifest: Record<string, unknown>): string {
	const root =
		typeof manifest.exports === "object" && manifest.exports ? Reflect.get(manifest.exports, ".") : manifest.exports
	const condition =
		typeof root === "object" && root ? (Reflect.get(root, "import") ?? Reflect.get(root, "default")) : root
	const entry = [condition, manifest.module, manifest.main].find((value) => typeof value === "string")
	return typeof entry === "string" ? entry.replace(/^\.\//, "") : "index"
}
