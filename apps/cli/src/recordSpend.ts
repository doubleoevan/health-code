import { writeFileSync } from "node:fs"
import type { RuntimeUsage, Sandbox, SandboxProvider } from "health-code"

// how often the spend file catches up with the sandbox time held between model calls
const spendIntervalMs = 30_000

// the wrapped provider, the usage callback and the final write of one spend recorder
type SpendRecorder<Provider extends SandboxProvider> = {
	provider: Provider
	onUsage: (usage: RuntimeUsage) => void
	finish: (usage?: RuntimeUsage) => void
}

type RecordSpendOptions<Provider extends SandboxProvider> = { file: string; provider: Provider }

/**
 * Keeps a spend file current from the moment a repository runtime exists: the settled model usage and each
 * repository runtime's time at the provider's price. A synchronous write survives a kill between writes.
 */
export function recordSpend<Provider extends SandboxProvider>({
	file,
	provider,
}: RecordSpendOptions<Provider>): SpendRecorder<Provider> {
	let settledUsage: RuntimeUsage | undefined
	const runtimeTimes = new Map<string, { startedAt: number; endedAt?: number }>()

	// write the settled usage with the time each repository runtime has held so far
	const writeSpend = (): void => {
		if (!settledUsage && !runtimeTimes.size) {
			return
		}

		// price each repository runtime's time at the provider's rate
		const now = Date.now()
		const repositoryCharges = [...runtimeTimes].map(([id, { startedAt, endedAt }]) => {
			const durationMs = (endedAt ?? now) - startedAt
			const upperBoundUsd = provider.estimateMaxCost(durationMs)
			return { resource: "repository" as const, id, durationMs, upperBoundUsd, deleted: endedAt !== undefined }
		})

		// keep the settled charges of the other runtimes, such as the Model Request Sandbox
		const otherCharges = settledUsage?.runtimes.filter((runtime) => runtime.resource !== "repository") ?? []
		const usage: RuntimeUsage = {
			modelCostUsd: settledUsage?.modelCostUsd ?? 0,
			modelReservedUsd: settledUsage?.modelReservedUsd ?? 0,
			runtimes: [...otherCharges, ...repositoryCharges],
			usageAsOf: new Date(now).toISOString(),
		}
		writeUsage(file, usage)
	}

	// catch up with the sandbox time on a timer that never holds the process open
	const timer = setInterval(writeSpend, spendIntervalMs)
	timer.unref()

	// start a runtime's time once it exists and end it once its deletion is confirmed
	const recordedProvider: Provider = {
		...provider,
		async createSandbox(name, operation): Promise<Sandbox> {
			const sandbox = await provider.createSandbox(name, operation)
			runtimeTimes.set(sandbox.id, { startedAt: Date.now() })
			writeSpend()
			return sandbox
		},
		async destroySandbox(sandbox, operation): Promise<void> {
			await provider.destroySandbox(sandbox, operation)
			const runtimeTime = runtimeTimes.get(sandbox.id)
			if (runtimeTime) {
				runtimeTime.endedAt = Date.now()
			}
			writeSpend()
		},
	}

	// keep each settled usage, and write the Inspection's own final usage when it reports one
	return {
		provider: recordedProvider,
		onUsage: (usage) => {
			settledUsage = usage
			writeSpend()
		},
		finish: (usage) => {
			clearInterval(timer)
			if (usage) {
				writeUsage(file, usage)
				return
			}
			writeSpend()
		},
	}
}

/**
 * Writes a spend file that counts nothing, for a check that has no repository runtime yet.
 */
export function writeZeroSpend(file: string): void {
	writeUsage(file, { modelCostUsd: 0, modelReservedUsd: 0, runtimes: [], usageAsOf: new Date().toISOString() })
}

function writeUsage(file: string, usage: RuntimeUsage): void {
	writeFileSync(file, `${JSON.stringify(usage)}\n`)
}
