import { InspectionError, type Operation } from "./contracts.ts"

/**
 * Throws the deadline error when the operation's signal has already aborted.
 */
export function checkOperation(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new InspectionError("deadline", "Inspection interrupted")
	}
}

/**
 * Bounds promises even when a callback or transport ignores cancellation.
 */
export async function bounded<T>(
	work: (signal: AbortSignal) => Promise<T>,
	options: Operation,
	toTimeoutError: () => InspectionError = () => new InspectionError("deadline", "Inspection interrupted"),
): Promise<T> {
	// combine the command deadline with caller cancellation
	const timeout = AbortSignal.timeout(Math.max(1, Math.min(2147483647, Math.floor(options.timeoutMs))))
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
	const reason = (): InspectionError =>
		options.signal?.aborted ? new InspectionError("cancelled", "Inspection interrupted") : toTimeoutError()
	if (signal.aborted || options.timeoutMs <= 0) {
		throw reason()
	}

	// arrange for cancellation to reject pending work
	let rejectAbort: () => void = () => {}
	const interrupted = new Promise<never>((_, reject) => {
		rejectAbort = () => reject(reason())
		signal.addEventListener("abort", rejectAbort, { once: true })
	})
	try {
		// race execution with the deadline and remove the listener afterward
		return await Promise.race([work(signal), interrupted])
	} finally {
		signal.removeEventListener("abort", rejectAbort)
	}
}
