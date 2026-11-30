import { guestFailureReasons } from "../guestFailureReasons.ts"
import { detectionReasons } from "../upgrades/readLockedDependencies.ts"

// the reason shown for any other Guest output. that output can quote the repository's files
const unlistedGuestFailure = "A project command failed. Its output is in the log."

// the Guest's reasons and the project detection reasons
const fixedReasons: ReadonlySet<string> = new Set([
	...Object.values(guestFailureReasons),
	...Object.values(detectionReasons),
])

/**
 * Returns the Guest's last stderr line when it is a fixed reason, and the fixed log pointer otherwise.
 */
export function toGuestFailureReason(stderr: string): string {
	const lastLine = stderr.trimEnd().split("\n").at(-1)?.trim() ?? ""
	return fixedReasons.has(lastLine) ? lastLine : unlistedGuestFailure
}
