import { parse } from "@babel/parser"
import { isSyntax, type Syntax, syntaxOptions } from "./readSyntax.ts"

/**
 * Parses a test file into its top-level statements without positions or comments.
 */
export function toTree(text: string): Syntax[] {
	const program = parse(text, syntaxOptions).program
	return JSON.parse(
		JSON.stringify([...program.directives, ...program.body], (key, value) =>
			["loc", "start", "end", "extra", "leadingComments", "innerComments", "trailingComments"].includes(key)
				? undefined
				: value,
		),
	)
}

/**
 * Returns the title of a direct test or it call whose title is a literal and whose body is a function.
 */
export function testName(statement: Syntax): string | undefined {
	// identify direct named test declarations
	const call = statement.expression

	// require a direct call to test or it
	if (
		!isSyntax(call) ||
		call.type !== "CallExpression" ||
		!isSyntax(call.callee) ||
		!["test", "it"].includes(String(call.callee.name))
	) {
		return
	}

	// require a literal title and a separate test body
	if (!Array.isArray(call.arguments) || call.arguments.length !== 2) {
		return
	}

	// name a test whose title is a literal and whose body is a function
	const [title, testFunction] = call.arguments
	const isFunction = ["ArrowFunctionExpression", "FunctionExpression"].includes(testFunction?.type)
	if (title?.type === "StringLiteral" && isFunction) {
		return title.value
	}
}

// trace matcher members back to an expect call
function expectReceiver(node: unknown): boolean {
	if (!isSyntax(node)) {
		return false
	}

	// follow the receiver through chained matcher properties
	if (node.type === "MemberExpression") {
		return expectReceiver(node.object)
	}
	return node.type === "CallExpression" && isSyntax(node.callee) && node.callee.name === "expect"
}

// locate the changed literal in the cited release text
function citedValue(quote: string, value: unknown): boolean {
	const text = String(value)
	if (!text) {
		return quote.includes('""') || quote.includes("''")
	}
	const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

	// preserve token boundaries when matching expected values
	const boundary = typeof value === "number" ? "[\\w.]" : "[\\w]"
	return new RegExp(`(?<!${boundary})${escaped}(?!${boundary})`, "i").test(quote)
}
function documentsExpectedValue(citation: Citation, value: unknown): boolean {
	const statement = citation.quote.toLowerCase().split(/,\s*not\b/)[0] ?? ""
	const symbolAt = statement.indexOf(citation.symbol.toLowerCase())

	// reject conditional or negated claims about the symbol
	if (symbolAt < 0 || /\b(not|never|cannot|unless|if|might|may|could|sometimes)\b|n['’]t\b/.test(statement)) {
		return false
	}
	const result = /\b(?:now\s+)?(?:returns?|yields?|produces?|resolves? to|defaults? to)\s+(.+)/.exec(
		statement.slice(symbolAt),
	)
	return (
		!!result?.[1] && citedValue(result[1].split(/\b(?:instead of|rather than|previously|formerly)\b/)[0] ?? "", value)
	)
}

function assertionCall(expression: unknown): boolean {
	// unwrap awaited assertions before checking the call
	const value = isSyntax(expression) && expression.type === "AwaitExpression" ? expression.argument : expression
	if (!isSyntax(value) || value.type !== "CallExpression" || !isSyntax(value.callee)) {
		return false
	}
	const target = value.callee

	// recognize supported assertion methods on their owning object
	if (
		target.name === "assert" ||
		(isSyntax(target.object) &&
			target.object.name === "assert" &&
			isSyntax(target.property) &&
			[
				"ok",
				"equal",
				"strictEqual",
				"notEqual",
				"notStrictEqual",
				"deepEqual",
				"deepStrictEqual",
				"notDeepEqual",
				"notDeepStrictEqual",
				"throws",
				"rejects",
				"doesNotThrow",
				"doesNotReject",
				"match",
				"doesNotMatch",
				"ifError",
			].includes(String(target.property.name)))
	) {
		return true
	}
	return isSyntax(target.property) && /^to[A-Z]/.test(String(target.property.name)) && expectReceiver(target.object)
}

/**
 * Reports whether a test callback asserts before any control flow.
 */
export function containsAssertion(statement: Syntax): boolean {
	const expression = statement.expression
	if (!isSyntax(expression) || !Array.isArray(expression.arguments)) {
		return false
	}

	// locate assertions inside the proposed test callback
	const body = expression.arguments[1]?.body
	if (!isSyntax(body)) {
		return false
	}
	if (assertionCall(body)) {
		return true
	}

	// require a block or a direct assertion expression
	if (body.type !== "BlockStatement" || !Array.isArray(body.body)) {
		return false
	}
	for (const line of body.body) {
		const value = line.expression ?? line.argument

		// recognize assertions returned or executed within the body
		if (assertionCall(value)) {
			return true
		}
		if (
			[
				"ReturnStatement",
				"ThrowStatement",
				"IfStatement",
				"TryStatement",
				"SwitchStatement",
				"ForStatement",
				"WhileStatement",
				"DoWhileStatement",
			].includes(line.type)
		) {
			return false
		}
	}
	return false
}

function expectation(value: Syntax): Syntax | undefined {
	if (value.type !== "CallExpression" || !Array.isArray(value.arguments) || !isSyntax(value.callee)) {
		return
	}
	const member = value.callee

	// require an ordinary method call for an editable expectation
	if (member.type !== "MemberExpression" || member.computed || !isSyntax(member.property) || !isSyntax(member.object)) {
		return
	}
	const method = member.property.name
	const receiver = member.object
	if (receiver.name === "assert" && ["equal", "strictEqual", "deepEqual", "deepStrictEqual"].includes(String(method))) {
		// identify the expected argument in a supported equality assertion
		return value.arguments[1]
	}
	if (
		receiver.type === "CallExpression" &&
		isSyntax(receiver.callee) &&
		receiver.callee.name === "expect" &&
		// restrict expect matchers to their expected-value argument
		["toBe", "toEqual", "toStrictEqual"].includes(String(method))
	) {
		return value.arguments[0]
	}
}
function containsSymbol(tree: unknown, symbol: string): boolean {
	// search nested syntax for the cited api symbol
	if (Array.isArray(tree)) {
		return tree.some((child) => containsSymbol(child, symbol))
	}
	if (!isSyntax(tree)) {
		return false
	}

	// compare node identifiers and descend into children
	return (
		(tree.type === "Identifier" && tree.name === symbol) ||
		Object.values(tree).some((child) => containsSymbol(child, symbol))
	)
}

// the API symbol and release quote that document a changed expectation
export type Citation = { symbol: string; quote: string }
/**
 * Masks each expected literal in a statement and reports whether the citation documents its new value.
 */
export function maskValues(
	statement: Syntax,
	citation?: Citation,
): { shape: string; values: string[]; cited: boolean[] } {
	// mask eligible expected literals while preserving the surrounding test
	const cited: boolean[] = []
	const values: string[] = []
	const shape = JSON.stringify(statement, (_, value) => {
		if (isSyntax(value)) {
			const literal = expectation(value)

			// collect the original literals and their release citations
			if (literal && ["NumericLiteral", "StringLiteral", "BooleanLiteral"].includes(literal.type)) {
				values.push(JSON.stringify(literal.value))
				cited.push(
					!!citation && containsSymbol(value, citation.symbol) && documentsExpectedValue(citation, literal.value),
				)
				literal.value = null
			}
		}

		// preserve all other syntax for structural comparison
		return value
	})
	return { shape, values, cited }
}

/**
 * Returns the literal module name of a vitest, jest or bun module registration call.
 */
export function mockedModule(statement: Syntax): Syntax | undefined {
	const call = statement.expression
	if (statement.type !== "ExpressionStatement" || !isSyntax(call) || call.type !== "CallExpression") {
		return
	}

	// require a plain method call
	const { callee } = call
	if (!isSyntax(callee) || callee.computed || !isSyntax(callee.object) || !isSyntax(callee.property)) {
		return
	}

	// require a literal module name as the first argument
	const name = `${callee.object.name}.${callee.property.name}`
	const module: unknown = Array.isArray(call.arguments) ? call.arguments[0] : undefined
	if (["vi.mock", "vi.doMock", "jest.mock", "jest.doMock", "mock.module"].includes(name) && isSyntax(module)) {
		return module.type === "StringLiteral" ? module : undefined
	}
}

/**
 * Returns the body statements of a describe call with a literal title and a function body.
 */
export function readDescribeBody(statement: Syntax): Syntax[] | undefined {
	const call = statement.expression
	if (!isSyntax(call) || call.type !== "CallExpression" || !isSyntax(call.callee) || call.callee.name !== "describe") {
		return
	}

	// require a literal title and a function whose body is a block
	const [title, testFunction, ...rest] = Array.isArray(call.arguments) ? call.arguments : []
	const isFunction = ["ArrowFunctionExpression", "FunctionExpression"].includes(testFunction?.type)
	if (title?.type !== "StringLiteral" || !isFunction || testFunction.body?.type !== "BlockStatement" || rest.length) {
		return
	}
	return Array.isArray(testFunction.body.body) ? testFunction.body.body : undefined
}

/**
 * Prints a describe call with its body left out.
 */
export function toOuterShape(statement: Syntax, body: Syntax[]): string {
	return JSON.stringify(statement, (_, value) => (value === body ? [] : value))
}

/**
 * Lists every named test's title at any depth of describe blocks.
 */
export function listTitles(statements: Syntax[]): string[] {
	return statements.flatMap((statement) => {
		const name = testName(statement)
		return name ? [name] : listTitles(readDescribeBody(statement) ?? [])
	})
}
