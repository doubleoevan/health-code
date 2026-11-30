import { randomUUID } from "node:crypto"
import { type Command, type CommandResult, InspectionError, type Observation, type Operation } from "../contracts.ts"
import { builtInLimits } from "../limitSettings.ts"
import { buildTestCommand } from "./buildTestCommand.ts"
import { type Runtime, remainingOperation, runCommand, runRequiredCommand } from "./requestRuntime.ts"

// the largest observer reply, which holds up to 2,000 findings for each channel
const maxObserverReplyBytes = 8 * 1024 * 1024

export type SandboxRuntimeState = {
	runtime: Runtime
	locked: boolean
	updating: boolean
	commands: number

	// retain capture handles and policy state for repository commands
	testCapture?: string
	hosts: string[]
	observations: Map<string, { connections: Observation; files: Observation }>
}

async function replaceTestCapture(
	instance: SandboxRuntimeState,
	command: { argv: string[] },
	capture: string | undefined,
	remaining: () => Operation,
): Promise<void> {
	if (capture || (command.argv[1] === "/opt/health-code/project.mjs" && command.argv[2] === "tests")) {
		// replace the previous reporter capture when a test run starts
		const previous = instance.testCapture
		instance.testCapture = capture
		if (previous) {
			await runRequiredCommand(instance.runtime, ["rm", "-rf", "--", previous], remaining())
		}
	}
}

// serialize commands on each sandbox
export async function executeCommand(instance: SandboxRuntimeState, command: Command): Promise<CommandResult> {
	if (instance.commands) {
		throw new InspectionError("sandbox-busy", "Repository command is active")
	}
	instance.commands++
	try {
		// share the command deadline with capture preparation
		const remaining = remainingOperation(command)
		const id = randomUUID()
		const dir = command.observe ? `/var/lib/health-code/evidence-${id}` : undefined
		const { argv, capture, maxOutputBytes, placeholderVariableCount } = buildTestCommand({
			command,
			dir,
			id,
			previous: instance.testCapture,
		})
		await replaceTestCapture(instance, command, capture, remaining)
		const result = await runCommand(instance.runtime, argv, command, maxOutputBytes)

		// associate observation evidence with this command id
		if (dir) {
			const missing: Observation = { complete: false, reason: "Installation observer unavailable", findings: [] }
			let evidence = { connections: missing, files: missing }
			try {
				// give the observer its own time. the command may have used all of its own
				const budget = { signal: command.signal, timeoutMs: builtInLimits.observerMs }
				const raw = await runRequiredCommand(
					instance.runtime,
					["/opt/health-code/bin/node", "/opt/health-code/observe.mjs", dir, ...instance.hosts],
					budget,
					{ isFullOutputRequired: true, maxBytes: maxObserverReplyBytes },
				)
				evidence = JSON.parse(raw)
			} catch {
				// Keep the check untested when the supervisor cannot provide complete evidence.
			}
			instance.observations.set(id, evidence)
			result.observationId = id
		}

		// release the command slot after recording its result
		return { ...result, placeholderVariableCount }
	} finally {
		instance.commands--
	}
}
