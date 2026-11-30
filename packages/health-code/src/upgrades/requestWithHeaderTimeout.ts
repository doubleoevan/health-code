// the timeout that ended a request: the one for its headers or the one for its whole answer
export type RequestTimeoutKind = "headers" | "answer"

/**
 * Reports the timeout that ended a request while the caller's own signal was still open.
 */
export class RequestTimeoutError extends Error {
	constructor(readonly kind: RequestTimeoutKind) {
		super(kind === "headers" ? "The request sent no headers in time" : "The request sent no whole answer in time")
	}
}

type RequestWithHeaderTimeoutOptions<Answer> = {
	request: typeof fetch
	url: string | URL | Request
	init?: RequestInit
	headerTimeoutMs: number

	// the timeout for the whole answer, the caller's own signal and the read of the answer inside that timeout
	answerTimeoutMs?: number
	signal?: AbortSignal
	readAnswer?: (response: Response) => Promise<Answer>
}

/**
 * Sends a request whose headers must arrive within one timeout and whose whole answer within another, and throws a
 * `RequestTimeoutError` that names the timeout that ran out.
 */
export async function requestWithHeaderTimeout<Answer = Response>({
	request,
	url,
	init,
	headerTimeoutMs,
	answerTimeoutMs,
	signal,
	readAnswer,
}: RequestWithHeaderTimeoutOptions<Answer>): Promise<Answer> {
	// start the header timeout, and the answer timeout when the caller sets one
	const headerTimeout = new AbortController()
	const headerTimer = setTimeout(() => headerTimeout.abort(), headerTimeoutMs)
	const answerTimeout = answerTimeoutMs === undefined ? undefined : AbortSignal.timeout(answerTimeoutMs)
	const timeouts = [headerTimeout.signal, ...(answerTimeout ? [answerTimeout] : [])]

	// end the request at the first timeout that runs out or at the caller's cancellation
	const callerSignals = [signal, init?.signal].filter((callerSignal) => callerSignal instanceof AbortSignal)
	try {
		// end the header timeout once the headers arrive. a large answer that streams slowly still arrives
		const response = await request(url, { ...init, signal: AbortSignal.any([...timeouts, ...callerSignals]) })
		clearTimeout(headerTimer)
		return readAnswer ? await readAnswer(response) : (response as Answer)
	} catch (error) {
		// keep the caller's cancellation and every failure that is not a passed timeout
		const isCallerAborted = callerSignals.some((callerSignal) => callerSignal.aborted)
		if (isCallerAborted || !timeouts.some((timeout) => timeout.aborted)) {
			throw error
		}

		// name the timeout that ran out
		throw new RequestTimeoutError(headerTimeout.signal.aborted ? "headers" : "answer")
	} finally {
		clearTimeout(headerTimer)
	}
}
