import { posix } from "node:path"
import type { CommandResult, TestFailure } from "../contracts.ts"

/**
 * Reads the errors of a complete typecheck.
 */
export function readCheckErrors([stage]: string[], result: CommandResult): TestFailure[] {
	return stage === "typecheck" && !result.stdoutTruncated ? readTypeErrors(result.stdout) : []
}

/**
 * Identifies each compiler error by file and message, or none when the output holds anything else.
 */
export function readTypeErrors(output: string): TestFailure[] {
	const errors: TestFailure[] = []
	const occurrences = new Map<string, number>()
	for (const line of output.split(/\r?\n/)) {
		// skip blank lines and indented explanations
		if (!line.trim() || /^\s/.test(line)) {
			continue
		}

		// leave errors without a source file unidentified
		const match = /^([^()]+\.(?:[cm]?[jt]sx?|json))\(\d+,\d+\): error (TS\d+: .*)$/.exec(line)
		const [, file, message] = match ?? []
		if (!file || !message) {
			return []
		}

		// omit line numbers so an edit above the error keeps its identity
		const path = posix.normalize(file)
		const name = toSortedUnions(message)
		const key = JSON.stringify([path, name])

		// number a repeated error so each occurrence keeps its own identity
		const occurrence = (occurrences.get(key) ?? 0) + 1
		occurrences.set(key, occurrence)
		errors.push({ workspace: ".", file: path, name: occurrence > 1 ? `${name} (${occurrence})` : name })
	}
	return errors
}

// sort the members of each flat quoted union so compilers that order them differently name the same error
function toSortedUnions(message: string): string {
	return message.replace(
		/'([^'(){}<>[\]]+ \| [^'(){}<>[\]]+)'/g,
		(_, union: string) => `'${union.split(" | ").sort().join(" | ")}'`,
	)
}
