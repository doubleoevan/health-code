import { type LimitName, type LimitSetting, limitSettings } from "./limitSettings.ts"
import { toDurationText, toLimitText } from "./toLimitText.ts"

/**
 * Records a limit that ended a check, an Agent Attempt or the Inspection: its name and value, how long the work ran,
 * the step that was running when the Inspection's limit ended it, and the setting and option that raise it.
 */
export type LimitReached = {
	limit: LimitName
	valueMs?: number
	valueUsd?: number
	valueCount?: number
	ranMs: number
	step?: string

	// the environment setting and the library option that raise the limit
	setting?: string
	option?: string
}

/**
 * Ends work at a reached limit, with the limit's record and its sentence or a reason that names the work instead.
 */
export class LimitReachedError extends Error {
	constructor(
		readonly limitReached: LimitReached,
		message = toLimitReachedText(limitReached),
	) {
		super(message)
		this.name = "LimitReachedError"
	}
}

/**
 * Builds the record of a reached limit from its limit setting.
 */
export function toLimitReached({
	limit,
	value,
	ranMs,
	step,
}: {
	limit: LimitName
	value: number
	ranMs: number
	step?: string
}): LimitReached {
	const { unit, setting, option }: LimitSetting = limitSettings[limit]
	return {
		limit,
		...toLimitValue(unit, value),
		ranMs: Math.max(0, Math.round(ranMs)),
		...(step && { step }),
		...(setting && { setting }),
		...(option && { option }),
	}
}

// place a limit's value under the field its unit names
function toLimitValue(
	unit: LimitSetting["unit"],
	value: number,
): Pick<LimitReached, "valueMs" | "valueUsd" | "valueCount"> {
	if (unit === "usd") {
		return { valueUsd: value }
	}
	return unit === "count" ? { valueCount: value } : { valueMs: value }
}

/**
 * Writes a reached limit for a reader, as in "The tests ran 20 minutes and reached their 20-minute limit. Raise
 * HEALTH_CODE_TESTS_MINUTES or limits.timeouts.tests to give them more."
 */
export function toLimitReachedText(limitReached: LimitReached): string {
	// name the limit's subject, its grammatical number and its value
	const { label, ceiling } = limitSettings[limitReached.limit]
	const subject = label.replace(/ (?:time|cost|turn)$/, "")
	const isPlural = subject === "tests"
	const valueText = toValueAdjective(limitReached)

	// name the running step when the Inspection's own limit ended it
	const ranText = toRanText(limitReached.ranMs)
	const sentence = limitReached.step
		? `The ${limitReached.step} ran ${ranText} when the ${subject} reached its ${valueText} limit.`
		: `The ${subject} ran ${ranText} and reached ${isPlural ? "their" : "its"} ${valueText} limit.`

	// name what raises the limit while it is under its limit ceiling
	const names = [limitReached.setting, limitReached.option].filter(Boolean).join(" or ")
	const isAtCeiling = (limitReached.valueMs ?? limitReached.valueUsd ?? limitReached.valueCount) === ceiling
	return names && !isAtCeiling ? `${sentence} Raise ${names} to give ${isPlural ? "them" : "it"} more.` : sentence
}

// write a reached limit's value before the word limit, as in "20-minute", "$25 cost" or "40-turn"
function toValueAdjective(limitReached: LimitReached): string {
	const { limit, valueUsd, valueCount, valueMs } = limitReached
	if (valueUsd !== undefined) {
		return `${toLimitText(limit, valueUsd)} cost`
	}
	if (valueCount !== undefined) {
		return `${toLimitText(limit, valueCount)}-${limitSettings[limit].label.split(" ").at(-1)}`
	}

	// write "20 minutes" as "20-minute"
	return toLimitText(limit, valueMs ?? 0).replace(/^([\d,.]+) (\w+?)s?$/, "$1-$2")
}

// round a running time to whole seconds below a minute and to whole minutes above
function toRanText(milliseconds: number): string {
	const unit = milliseconds < 60_000 ? 1000 : 60_000
	return toDurationText(Math.round(milliseconds / unit) * unit)
}
