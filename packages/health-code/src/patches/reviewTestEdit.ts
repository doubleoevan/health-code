import { isPackagePath } from "./isPackagePath.ts"
import type { Syntax } from "./readSyntax.ts"
import {
	type Citation,
	containsAssertion,
	listTitles,
	maskValues,
	mockedModule,
	readDescribeBody,
	testName,
	toOuterShape,
	toTree,
} from "./readTestSyntax.ts"

// the kind of edit a review accepted
type Review = { kind: "mock" } | { kind: "coverage"; names: string[] } | { kind: "expectation"; name: string }

export function reviewNewTest(contents: string): { kind: "coverage"; names: string[] } {
	const statements = toTree(contents).filter((statement) => statement.type !== "ImportDeclaration")

	// require new top-level cases to have distinct names and assertions
	const names = statements.map((statement) => containsAssertion(statement) && testName(statement))
	if (
		!names.length ||
		!names.every((name): name is string => typeof name === "string" && !!name) ||
		new Set(names).size !== names.length
	) {
		throw new Error("New test files require named cases with assertions")
	}

	// return the names to verify in the final inventory
	return { kind: "coverage", names }
}

// accept named cases with assertions added among the unchanged statements. inside a describe block, reject any other
// addition as an edit outside one named test
function reviewAddedCases({
	previous,
	next,
	isInBlock,
}: {
	previous: Syntax[]
	next: Syntax[]
	isInBlock: boolean
}): Review {
	let index = 0
	const names: string[] = []
	for (const statement of next) {
		// retain existing statements in their original order
		if (index < previous.length && JSON.stringify(statement) === JSON.stringify(previous[index])) {
			index++
			continue
		}
		const name = containsAssertion(statement) && testName(statement)

		// reject additions without a named test and an assertion
		if (!name) {
			throw new Error(isInBlock ? outsideOneTest : "Added coverage must contain a named assertion")
		}
		names.push(name)
	}
	if (index !== previous.length) {
		// reject omissions from the original test file
		throw new Error(isInBlock ? outsideOneTest : "Existing test structure changed")
	}
	return { kind: "coverage", names }
}

// accept a moved mock only when both paths belong to the upgraded package
function isMockMove(previous: Syntax, next: Syntax, dependency: string): boolean {
	const old = mockedModule(previous)
	const proposed = mockedModule(next)

	// match the package root and its subpaths
	const isOwned = (module: Syntax): boolean => isPackagePath({ path: String(module.value), dependency })
	if (!old || !proposed || !isOwned(old) || !isOwned(proposed)) {
		return false
	}

	// require the rest of the statement to match
	return JSON.stringify(next) === JSON.stringify(previous, (_, value) => (value === old ? proposed : value))
}

// reject merged mocks and comments that change how a test runs
function requireDistinctMocks(review: { previous: Syntax[]; next: Syntax[]; before: string; after: string }): void {
	const toNames = (statements: Syntax[]): unknown[] => statements.flatMap((item) => mockedModule(item)?.value ?? [])
	const toDirectives = (text: string): string =>
		(text.match(/@(?:vitest|jest)-environment\b.*|@ts-\w+/g) ?? []).join("\n")

	// compare the number of distinct mocks and the directives
	const countUnique = (names: unknown[]): number => new Set(names).size
	if (
		countUnique(toNames(review.previous)) !== countUnique(toNames(review.next)) ||
		toDirectives(review.before) !== toDirectives(review.after)
	) {
		throw new Error("Existing test structure changed")
	}
}

type ReviewTestEditOptions = { before: string; after: string; citation?: Citation; mockDependency?: string }

/**
 * Accepts added test cases, one expected literal in an otherwise identical named test, or moved mock paths, at the
 * top level or inside unchanged describe blocks.
 */
export function reviewTestEdit({ before, after, citation, mockDependency }: ReviewTestEditOptions): Review {
	const previous = toTree(before)
	const next = toTree(after)
	const changed = toChangedStatements(previous, next)

	// accept a set of changes made only of moved mock paths
	const isMoved = (item: Syntax): boolean => {
		const original = previous[next.indexOf(item)]
		return !!mockDependency && !!original && isMockMove(original, item, mockDependency)
	}
	if (next.length === previous.length && changed.length && changed.every(isMoved)) {
		requireDistinctMocks({ previous, next, before, after })
		return { kind: "mock" }
	}

	// reject a title repeated anywhere in the file. it matches two inventory cases
	const review = reviewStatements({ previous, next, changed, citation, isInBlock: false })
	const titles = listTitles(next)
	const reviewedNames = toReviewedNames(review)
	if (reviewedNames.some((name) => titles.filter((title) => title === name).length > 1)) {
		throw new Error("The test title repeats in this file, so its result cannot be told apart")
	}
	return review
}

// the rejection for an edit that leaves the one named test it belongs to
const outsideOneTest = "The test edit must stay inside one named test"

// the test names a review accepted
function toReviewedNames(review: Review): string[] {
	if (review.kind === "coverage") {
		return review.names
	}
	return review.kind === "expectation" ? [review.name] : []
}

// the statements of `next` that differ from the statement at the same index of `previous`
function toChangedStatements(previous: Syntax[], next: Syntax[]): Syntax[] {
	return next.filter((item, index) => JSON.stringify(item) !== JSON.stringify(previous[index]))
}

type ReviewStatementsOptions = {
	previous: Syntax[]
	next: Syntax[]
	changed?: Syntax[]
	citation?: Citation
	isInBlock: boolean
}

// review one list of statements: the file's top level or the body of an unchanged describe block
function reviewStatements({
	previous,
	next,
	changed = toChangedStatements(previous, next),
	citation,
	isInBlock,
}: ReviewStatementsOptions): Review {
	if (next.length > previous.length) {
		return reviewAddedCases({ previous, next, isInBlock })
	}

	// reject any other change to several statements
	if (next.length !== previous.length || changed.length !== 1 || !changed[0]) {
		throw new Error(isInBlock ? outsideOneTest : "Existing test structure changed")
	}
	const index = next.indexOf(changed[0])
	const old = previous[index],
		proposed = next[index]
	if (!old || !proposed) {
		throw new Error("Unattributed test edit")
	}

	// recurse into a describe block whose title and everything outside its body are unchanged
	const oldBlock = readDescribeBody(old),
		newBlock = readDescribeBody(proposed)
	if (oldBlock || newBlock) {
		if (!oldBlock || !newBlock || toOuterShape(old, oldBlock) !== toOuterShape(proposed, newBlock)) {
			throw new Error(outsideOneTest)
		}
		return reviewStatements({ previous: oldBlock, next: newBlock, citation, isInBlock: true })
	}

	// review a changed test case
	return reviewExpectation({ old, proposed, citation })
}

type ReviewExpectationOptions = { old: Syntax; proposed: Syntax; citation?: Citation }

// require one changed literal in the same named test, documented by the citation when there is one
function reviewExpectation({ old, proposed, citation }: ReviewExpectationOptions): Review {
	const name = testName(old)
	if (!name || testName(proposed) !== name) {
		throw new Error(outsideOneTest)
	}
	const left = maskValues(old),
		right = maskValues(proposed, citation)
	if (left.shape !== right.shape || left.values.filter((value, i) => value !== right.values[i]).length !== 1) {
		throw new Error("Test edit changed more than one literal expectation")
	}

	// verify that the changed expectation matches the quoted behavior
	const change = left.values.findIndex((value, i) => value !== right.values[i])
	if (citation && !right.cited[change]) {
		throw new Error("Release citation must document the changed assertion’s API and expected value")
	}
	return { kind: "expectation", name }
}
