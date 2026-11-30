import { checkOperation } from "../boundOperation.ts"
import type { InspectionContext } from "../collectEvents.ts"
import type { Observation, Sandbox } from "../contracts.ts"

// supply incomplete evidence for upgrades skipped before installation, and the file evidence a network-only check skips
export const unobserved: Observation = { complete: false, findings: [], reason: "Installation has not been observed" }
const unwatchedFiles: Observation = { complete: true, findings: [] }

/**
 * Reads a command's network and filesystem observations and emits a Sandbox Event for each blocked connection.
 */
export async function readObservation(options: {
	context: InspectionContext
	sandbox: Sandbox
	id?: string
	signal?: AbortSignal
	isNetworkOnly?: boolean
}): Promise<Observation> {
	const { context, sandbox, id, signal, isNetworkOnly = false } = options

	// leave a command without an observation unobserved
	if (!id) {
		return unobserved
	}

	// combine network and filesystem observations
	const provider = context.options.sandboxProvider
	const [network, files] = await Promise.all([
		provider.readAttemptedConnections(sandbox, id),
		isNetworkOnly ? unwatchedFiles : provider.readFileChanges(sandbox, id),
	])
	checkOperation(signal)

	// emit a sandbox event for each blocked connection
	const findings = [...network.findings, ...files.findings]
	for (const finding of findings) {
		checkOperation(signal)
		if (finding.kind === "connection" && finding.outcome === "blocked") {
			await context.emit({
				type: "sandbox.event",
				action: "connection-blocked",
				sandboxId: sandbox.id,
				detail: finding.destination,
			})
		}
	}

	// report coverage across the requested observation channels
	return {
		complete: network.complete && files.complete,
		findings,
		reason:
			[toMissingActivity("network connections", network), toMissingActivity("filesystem changes", files)]
				.filter(Boolean)
				.join(" ") || undefined,
		...(network.destinations ? { destinations: network.destinations } : {}),
		...(network.omittedFindings || files.omittedFindings
			? { omittedFindings: (network.omittedFindings ?? 0) + (files.omittedFindings ?? 0) }
			: {}),
	}
}

// name the activity an incomplete observation could not verify
function toMissingActivity(activity: string, observation: Observation): string | undefined {
	if (!observation.complete) {
		return [`Could not verify all ${activity}.`, observation.reason].filter(Boolean).join(" ")
	}
}
