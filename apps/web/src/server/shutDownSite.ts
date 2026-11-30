import type { Inspections } from "./executeInspection.ts"

// the time running Inspections get to settle before the server closes
const graceMs = 25_000

/**
 * Stops the site on SIGTERM or SIGINT. Each worker closes admission and settles its running Inspections within the
 * grace period, then the server closes its connections and the process exits.
 */
export function listenForShutdown({
	workers,
	server,
	exit = process.exit,
}: {
	workers: () => Inspections[]
	server: { stop(closeActiveConnections?: boolean): Promise<void> | void }
	exit?: (code: number) => void
}): void {
	// shut down once, however many signals arrive
	let isStopping = false
	const shutDown = async (): Promise<void> => {
		if (isStopping) {
			return
		}
		isStopping = true

		// settle every worker once, even when the configured worker replaced the read-only one
		await Promise.all([...new Set(workers())].map((worker) => worker.shutDown(graceMs)))
		await server.stop(true)
		exit(0)
	}
	process.once("SIGTERM", () => void shutDown())
	process.once("SIGINT", () => void shutDown())
}
