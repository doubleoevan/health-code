/**
 * Formats the hour and minute of a time in UTC, from epoch milliseconds or an ISO timestamp.
 */
export function toUtcTime(time: number | string): string {
	return `${new Date(time).toISOString().slice(11, 16)} UTC`
}
