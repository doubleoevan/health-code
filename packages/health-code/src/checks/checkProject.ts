import { z } from "zod"
import { checkOperation } from "../boundOperation.ts"
import type { CheckTimeoutError, InspectionContext } from "../collectEvents.ts"
import type {
	Baseline,
	CheckResult,
	Command,
	CommandResult,
	EcosystemAdapter,
	Evidence,
	InspectionOptions,
	InspectionReport,
	Observation,
	Operation,
	Project,
	Sandbox,
	Upgrade,
	UpgradeReport,
} from "../contracts.ts"
import { InspectionError, SandboxUnavailableError } from "../contracts.ts"
import { toLimitReached, toLimitReachedText } from "../limitReached.ts"
import { limitSettings } from "../limitSettings.ts"
import { redactSecrets } from "../redactSecrets.ts"
import type { CheckStage } from "../sizeFromBaseline.ts"
import {
	ProjectEvidenceError,
	parseRegistryVersions,
	type RegistryVersions,
	toPartialLookupIssue,
	toRegistryLookupIssue,
} from "../upgrades/parseRegistryVersions.ts"
import { selectUpgrades } from "../upgrades/selectUpgrades.ts"
import { toUntestedResult, toUpgradeInstallTimeout } from "./confirmCheck.ts"
import { installDeclaredPackageManager, type PackageManagerSource } from "./installDeclaredPackageManager.ts"
import { mergeTestInventory } from "./mergeTestInventory.ts"
import { readObservation, unobserved } from "./readObservation.ts"
import { readCheckErrors } from "./readTypeErrors.ts"
import { selectUpgradeTarget } from "./selectUpgradeTarget.ts"
import { toGuestFailureReason } from "./toGuestFailureReason.ts"
import { toTestCheck } from "./toTestCheck.ts"

const projectSchema = z.object({
	manager: z.enum(["npm", "bun", "pnpm", "yarn"]),
	version: z.string(),
	sources: z.record(z.string(), z.record(z.string(), z.string())),
	skipped: z.array(z.string()),
	typecheck: z.enum(["build", "check", "none"]),
	testScript: z.string().optional(),
	environment: z.array(z.string()),
})
const guest = ["node", "/opt/health-code/project.mjs"]
export function toUntestedBaseline(reason: string): Baseline {
	const result = toUntestedResult(reason)
	return { install: result, typecheck: result, tests: result }
}

export function skippedUpgrade(upgrade: Upgrade, reason: string, detail?: string): UpgradeReport {
	const result = toUntestedResult(reason)
	return {
		...upgrade,
		...toUntestedBaseline(reason),
		result: detail ? { ...result, detail } : result,
		observation: unobserved,
	}
}

export class NodeAdapter implements EcosystemAdapter {
	// the detected project, the source of the package manager that ran and the reason a target is too new
	project?: Project
	packageManagerSource: PackageManagerSource = {}
	tooNewReason?: string
	lastObservation?: Observation
	watchChecks = false
	private skipsInstallScripts = false
	private reportedPlaceholders = false
	constructor(
		private readonly context: InspectionContext,
		private readonly sandbox: Sandbox,
	) {}
	async resetProject(): Promise<void> {
		await this.context.step("setup", "Restore inspected project", (options) =>
			this.context.options.sandboxProvider.resetProject(this.sandbox, options),
		)
	}

	// collect guest metadata within its stage timeout
	async data(args: string[], stage: "setup" | "detect" | "registry" = "setup"): Promise<unknown> {
		return this.context.step(stage, args[0] ?? "Read project", (options, stepId) =>
			this.readMetadata(args, options, stepId),
		)
	}

	private async readMetadata(args: string[], options: Operation, stepId?: string): Promise<unknown> {
		const result = await this.call(args, options)
		if (args[0] === "registry" && result.timedOut) {
			throw new InspectionError("registry-command-timeout", "Registry command timed out")
		}

		// keep the Guest's output in the log and name only a fixed reason. the output can quote repository files
		if (result.exitCode || result.stdoutTruncated) {
			const stderr = redactSecrets(result.stderr).slice(-512)
			if (stepId && stderr) {
				await this.context.emit({ type: "detail", stepId, stream: "stderr", text: stderr, truncated: false })
			}
			throw new ProjectEvidenceError(stderr ? toGuestFailureReason(stderr) : "Incomplete project metadata")
		}

		// Reject malformed metadata before using it as project evidence.
		try {
			return JSON.parse(result.stdout)
		} catch {
			throw new ProjectEvidenceError("Invalid project metadata")
		}
	}

	// replace the bundled package manager with the version the repository declares
	async installDeclaredPackageManager(): Promise<void> {
		this.packageManagerSource = await installDeclaredPackageManager({
			context: this.context,
			sandbox: this.sandbox,
			readDeclaredPackageManager: () =>
				this.readMetadata(["declared-package-manager"], this.context.operation("setup")),
		})
	}

	// validate the detected project against the adapter schema
	async detectProject(): Promise<Project> {
		const result = projectSchema.safeParse(await this.data(["detect"], "detect"))
		if (!result.success) {
			throw new ProjectEvidenceError("Unsupported project metadata")
		}
		this.project = result.data
		return result.data
	}

	// return the full skipped list for an empty selection
	async listUpgrades(project: Project, limit: number): Promise<InspectionReport["selection"]> {
		if (limit === 0 && this.context.options.mode !== "listUpgrades") {
			return { eligible: [], selected: [], omitted: [], skipped: [...project.skipped] }
		}
		const target = this.context.options.upgrade
		if (target) {
			// ask the guest for the version's status under the package manager's release age
			const { selection, tooNewReason } = await selectUpgradeTarget({
				project,
				target,
				readTargetCheck: (lockedVersions) =>
					this.data(["target", target.dependency, target.to, ...lockedVersions], "registry").catch((error: unknown) =>
						this.toUnavailableTargetCheck(error),
					),
			})
			this.tooNewReason = tooNewReason
			return selection
		}
		return this.lookUpUpgrades(project, limit)
	}

	// leave the install to decide when the registry check fails, and keep a stop or a lost sandbox as the failure
	private toUnavailableTargetCheck(error: unknown): undefined {
		this.context.assertActive()
		if (error instanceof SandboxUnavailableError) {
			throw error
		}
		return undefined
	}

	private async lookUpUpgrades(project: Project, limit: number): Promise<InspectionReport["selection"]> {
		const names = Object.keys(project.sources)
		const { timeoutMs } = this.context.operation("registry")

		try {
			const registryVersions = await this.readRegistry("registry", names)
			const selection = selectUpgrades(project, registryVersions.versions, limit)
			const registryLookupIssue = toPartialLookupIssue({ names, registryVersions, timeoutMs })
			return registryLookupIssue ? { ...selection, registryLookupIssue } : selection
		} catch (error) {
			// Preserve external cancellation and event-delivery failures.
			this.context.assertActive()
			return { ...selectUpgrades(project, {}, limit), registryLookupIssue: toRegistryLookupIssue(error, timeoutMs) }
		}
	}

	async registry(names: string[]): Promise<Record<string, string[]>> {
		return (await this.readRegistry("lookup", names)).versions
	}

	private async readRegistry(action: "lookup" | "registry", names: string[]): Promise<RegistryVersions> {
		if (!names.length) {
			return { versions: {}, packageTimeoutCount: 0, hasRegistryDeadlineExpired: false }
		}

		return this.context.step(
			action === "registry" ? "registry" : "setup",
			action,
			async (options, stepId) =>
				parseRegistryVersions(await this.readMetadata([action, ...names], options, stepId), names),
			(result) => {
				const availablePackageCount = Object.keys(result.versions).length
				return availablePackageCount === names.length ? "passed" : availablePackageCount ? "untested" : "failed"
			},
		)
	}

	private async call(args: string[], options: Operation, observe: boolean | "network" = false): Promise<CommandResult> {
		// enforce cancellation before dispatching a guest command
		checkOperation(options.signal)
		const result = await this.context.options.sandboxProvider.executeCommand(this.sandbox, {
			...options,
			argv: [...guest, ...args],
			...toCommandEnvironment(this.context.options.applicationEnvironment, this.project?.environment),
			observe,
		})

		// Publish placeholder counts only while the stage can still accept evidence.
		checkOperation(options.signal)
		if (this.project && !this.reportedPlaceholders && result.placeholderVariableCount !== undefined) {
			this.reportedPlaceholders = true
			await this.context.emit({
				type: "sandbox.event",
				action: "credentials-withheld",
				sandboxId: this.sandbox.id,
				placeholderVariableCount: result.placeholderVariableCount,
			})
		}
		return result
	}
	async install(): Promise<CheckResult> {
		return (await this.check(["install"], this.watchChecks)).check
	}

	// install the original dependencies, skipping scripts when the locked network broke one
	async installBaseline(): Promise<CheckResult> {
		const first = (await this.check(["install"], true)).check
		const hasOffListConnection = this.lastObservation?.findings.some((finding) => finding.kind === "connection")
		if (first.status !== "failed" || !hasOffListConnection) {
			return first
		}

		// use the same install policy for every later comparison
		await this.resetProject()
		this.skipsInstallScripts = true
		const second = (await this.check(["install"], true)).check
		if (second.status === "passed") {
			return { ...second, evidence: [...first.evidence, ...second.evidence] }
		}

		// restore the normal policy when scripts were not the cause
		this.skipsInstallScripts = false
		return first
	}

	// observe lockfile resolution separately from installation
	async resolveLock(): Promise<{ check: CheckResult; observation: Observation }> {
		return this.check(["install", "--resolve-lock"], true)
	}
	async refreshInstallation(): Promise<{ check: CheckResult; observation: Observation }> {
		return this.check(["install", "--update-lock"], true)
	}

	// observe installation of the requested upgrade
	async bumpDependency(upgrade: Upgrade): Promise<{ check: CheckResult; observation: Observation }> {
		const install = await this.check(["install", upgrade.dependency, upgrade.to], true)
		const { check } = install

		// name the upgrade's install time when no limit of its own was reached
		if (check.status === "untested" && check.reason === "command-timeout" && !check.limitReached) {
			check.detail = toUpgradeInstallTimeout(check.evidence.at(-1)?.durationMs)
		}
		return install
	}
	private async check(
		args: string[],
		observe: boolean | "network" = false,
	): Promise<{ check: CheckResult; observation: Observation }> {
		const stage = args[0] as "install" | "typecheck" | "tests"
		return this.context.step(
			stage,
			stage,
			async (options, stepId) => {
				const raw = await this.call(this.withScriptPolicy(args), options, observe)
				checkOperation(options.signal)

				// attach redacted output and optional installation observations
				const evidence = await this.recordOutput(raw, stepId, options.signal)
				const observation = observe
					? await this.observe(raw.observationId, options.signal, observe === "network")
					: unobserved
				this.lastObservation = observation

				// derive an initial check status from command completion
				let check: CheckResult =
					raw.exitCode === 0
						? { status: "passed", evidence: [evidence] }
						: { status: "failed", evidence: [evidence], failingTests: readCheckErrors(args, raw) }
				if (raw.timedOut) {
					check = this.toCommandTimeout(stage, options.timeoutMs, evidence)
				} else if (stage === "tests") {
					// reconcile test failures with the runner's structured report
					check = await this.testResult(check, options)
					if (args.includes("--inventory")) {
						check = mergeTestInventory({ check, commandResult: raw, evidence })
					}
				}
				return { check: this.withPolicyDisclosure(stage, check), observation }
			},
			(value) => value.check.status,
			(error) => ({ check: this.withPolicyDisclosure(stage, this.toTimedOutCheck(error)), observation: unobserved }),
		)
	}

	// record a check that reached its check limit as untested, naming the step and its limit
	private toTimedOutCheck(error: CheckTimeoutError): CheckResult {
		this.lastObservation = unobserved
		const evidence: Evidence = {
			stdout: "",
			stderr: error.message,
			exitCode: 124,
			durationMs: error.limitMs,
			stdoutTruncated: false,
			stderrTruncated: false,
		}
		return {
			...toUntestedResult("command-timeout", [evidence]),
			detail: error.message,
			limitReached: error.limitReached,
		}
	}

	// name the check's own limit when its command used all of it. a shorter window or an early stop names nothing here
	// count a run within 10% of the limit as reaching it, to allow for the Guest's own start and exit
	private toCommandTimeout(stage: CheckStage, timeoutMs: number, evidence: Evidence): CheckResult {
		const limitMs = this.context.stageLimitMs(stage)
		if (timeoutMs < limitMs || evidence.durationMs < limitMs * 0.9) {
			return toUntestedResult("command-timeout", [evidence])
		}
		const limitReached = toLimitReached({ limit: stage, value: limitMs, ranMs: evidence.durationMs })
		return {
			...toUntestedResult("command-timeout", [evidence]),
			detail: toLimitReachedText(limitReached),
			limitReached,
		}
	}

	// apply and disclose the install policy chosen for the baseline
	private withScriptPolicy(args: string[]): string[] {
		return args[0] === "install" && this.skipsInstallScripts ? [...args, "--ignore-scripts"] : args
	}
	private withPolicyDisclosure(stage: string, check: CheckResult): CheckResult {
		return stage === "install" && this.skipsInstallScripts ? { ...check, installScriptsSkipped: true } : check
	}

	// redact and publish the bounded command output
	private async recordOutput(raw: CommandResult, stepId: string, signal?: AbortSignal): Promise<Evidence> {
		const evidence: Evidence = {
			stdout: redactSecrets(raw.stdout).slice(0, 65536),
			stderr: redactSecrets(raw.stderr).slice(0, 65536),
			exitCode: raw.exitCode,
			durationMs: raw.durationMs,
			stdoutTruncated: raw.stdoutTruncated || raw.stdout.length > 65536,
			stderrTruncated: raw.stderrTruncated || raw.stderr.length > 65536,
		}
		for (const stream of ["stdout", "stderr"] as const) {
			checkOperation(signal)
			if (evidence[stream]) {
				await this.context.emit({
					type: "detail",
					stepId,
					stream,
					text: evidence[stream],
					truncated: evidence[`${stream}Truncated` as "stdoutTruncated" | "stderrTruncated"],
				})
			}
		}
		return evidence
	}

	// retain incomplete test evidence when the reporter failed
	private async testResult(result: CheckResult, options: Operation): Promise<CheckResult> {
		const reportResult = await this.call(["report"], options)
		return toTestCheck({ result, reportResult, includeTestInventory: this.context.options.includeTestInventory })
	}
	private async observe(id?: string, signal?: AbortSignal, isNetworkOnly = false): Promise<Observation> {
		return readObservation({ context: this.context, sandbox: this.sandbox, id, signal, isNetworkOnly })
	}

	// select the typecheck mode detected in the project
	async typecheck(): Promise<CheckResult> {
		return this.project?.typecheck === "none"
			? toUntestedResult("no-tsconfig")
			: (await this.check(["typecheck", this.project?.typecheck ?? "check"])).check
	}

	// run the declared test script with the selected inventory policy and the workspace report limit
	async test(): Promise<CheckResult> {
		if (!this.project?.testScript) {
			return toUntestedResult("missing-test-script")
		}

		// add the inventory flag and any workspace report limit other than the default
		const inventory = this.context.options.includeTestInventory ? ["--inventory"] : []
		const args = ["tests", ...inventory, ...toWorkspaceReportArguments(this.context.maxWorkspaceReportBytes)]
		return (await this.check(args, this.watchChecks && "network")).check
	}
}

// pass the Guest a workspace report limit other than its default
function toWorkspaceReportArguments(maxWorkspaceReportBytes: number): string[] {
	const isDefault = maxWorkspaceReportBytes === limitSettings.workspaceReportSize.defaultValue
	return isDefault ? [] : [`--workspace-report-bytes=${maxWorkspaceReportBytes}`]
}

// replace placeholders with the caller's safe test values
function toCommandEnvironment(
	setting: InspectionOptions["applicationEnvironment"],
	names?: string[],
): Pick<Command, "environment" | "environmentValues"> {
	if (setting === "empty") {
		return { environment: [] }
	}
	return { environment: names, environmentValues: typeof setting === "object" ? setting : undefined }
}
