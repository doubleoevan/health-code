import { guestFailureReasons } from "../guestFailureReasons.ts"

export class ResponseTooLargeError extends Error {}

/**
 * Cancels oversized response bodies before decoding their JSON.
 */
export async function readBoundedJson(response: Response, bound: ReadBound): Promise<unknown> {
	return JSON.parse(await readBoundedText(response, bound))
}

// the most bytes to read, and the count of bytes read so far that a caller watches
type ReadBound = { maxBytes: number; progress?: { bytesRead?: number } }

/**
 * Reads a response body as text and cancels it once it passes the size limit. Adds the bytes it reads to `progress`.
 */
export async function readBoundedText(response: Response, { maxBytes, progress }: ReadBound): Promise<string> {
	if (!response.body) {
		throw new Error(guestFailureReasons.emptyMetadataResponse)
	}

	// decode each chunk as it arrives, so the bytes are never held twice, and count it for the caller's progress
	const decoder = new TextDecoder()
	let text = ""
	const isWithinBound = await forEachBoundedChunk(response.body, maxBytes, (chunk) => {
		if (progress) {
			progress.bytesRead = (progress.bytesRead ?? 0) + chunk.byteLength
		}
		text += decoder.decode(chunk, { stream: true })
	})

	// reject an oversized body, and flush the decoder after the last chunk
	if (!isWithinBound) {
		throw new ResponseTooLargeError(guestFailureReasons.metadataSizeLimit)
	}
	return text + decoder.decode()
}

/**
 * Reads a stream's bytes and cancels it once it passes the size limit. Returns nothing for a stream past the limit.
 */
export async function readBoundedBytes(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const chunks: Uint8Array[] = []
	const isWithinBound = await forEachBoundedChunk(stream, maxBytes, (chunk) => void chunks.push(chunk))
	return isWithinBound ? new Uint8Array(Buffer.concat(chunks)) : undefined
}

// hand each chunk of a stream to the caller, and answer false once the stream passes the size limit and is cancelled
async function forEachBoundedChunk(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	onChunk: (chunk: Uint8Array) => void,
): Promise<boolean> {
	const reader = stream.getReader()
	let byteCount = 0
	try {
		for (let part = await reader.read(); !part.done; part = await reader.read()) {
			// hand the chunk on and count its bytes
			onChunk(part.value)
			byteCount += part.value.byteLength

			// cancel the stream once it passes the limit
			if (byteCount > maxBytes) {
				await reader.cancel()
				return false
			}
		}
		return true
	} finally {
		// release the stream after the last read or the cancel
		reader.releaseLock()
	}
}
