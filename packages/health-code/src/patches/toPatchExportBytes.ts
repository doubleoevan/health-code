/**
 * Sizes the output that holds an exported Patch: twice its size limit, which holds every escaped mailbox byte, and
 * room for the reply around it.
 */
export function toPatchExportBytes(maxPatchBytes: number): number {
	return 2 * maxPatchBytes + 4096
}
