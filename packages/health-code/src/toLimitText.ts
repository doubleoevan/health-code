import { hour, type LimitName, type LimitSetting, limitSettings, minute, second } from "./limitSettings.ts"

/**
 * Formats a limit's value for customer copy, such as "3 hours", "20 minutes", "$60" or "16 GiB".
 */
export function toLimitText(name: LimitName, value: number): string {
	return toValueText(limitSettings[name], value)
}

/**
 * Writes a value in its limit's unit.
 */
export function toValueText({ unit }: LimitSetting, value: number): string {
	if (unit === "time") {
		return toDurationText(value)
	}
	const unitSuffixes = { usd: "", count: "", bytes: " bytes", mib: " MiB", gib: " GiB", vcpus: " vCPUs" }
	return `${unit === "usd" ? "$" : ""}${value.toLocaleString("en-US")}${unitSuffixes[unit]}`
}

/**
 * Formats a duration in the largest whole unit, such as "3 hours", "90 minutes" or "45 seconds".
 */
export function toDurationText(milliseconds: number): string {
	const units: [number, string][] = [
		[hour, "hour"],
		[minute, "minute"],
		[second, "second"],
	]
	const [size, name] = units.find(([size]) => milliseconds >= size && milliseconds % size === 0) ?? [second, "second"]
	const count = Math.round(milliseconds / size)
	return `${count.toLocaleString("en-US")} ${name}${count === 1 ? "" : "s"}`
}
