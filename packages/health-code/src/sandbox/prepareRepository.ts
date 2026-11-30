import { gzipSync } from "node:zlib"
import { bounded } from "../boundOperation.ts"
import { InspectionError, type Operation } from "../contracts.ts"
import { builtInLimits } from "../limitSettings.ts"
import { packageFiles, readPackageFile } from "../readPackageFile.ts"
import { toRepositoryUrl } from "../toRepositoryUrl.ts"
import { confirmNetworkPolicy, registryHosts, toProvisioningHosts } from "./networkPolicy.ts"
import { aptSourceFiles, checkout, policyProbe, provision } from "./provision.ts"
import { providerRequest, type Runtime, remainingOperation, runRequiredCommand } from "./requestRuntime.ts"

/**
 * Provisions a new runtime, installs the Guest bundles and checks out the inspected repository at its commit.
 */
export async function prepareRepository(options: {
	runtime: Runtime
	url: string
	operation: Operation & { revision?: string }
	revision?: string
}): Promise<string> {
	const { runtime, url, operation, revision } = options

	// check the repository address and share the operation's time across the steps
	const repositoryUrl = toRepositoryUrl(url)
	const remaining = remainingOperation(operation)

	// open the network to the image's mirrors, the npm registry and GitHub only. no repository file exists yet
	const aptSources = await runRequiredCommand(
		runtime,
		["sh", "-c", `cat ${aptSourceFiles} 2>/dev/null; true`],
		remaining(),
	)
	await replacePolicy(runtime, toProvisioningHosts(aptSources), remaining())
	await awaitPolicy(runtime, { reachable: registryHosts[0] }, remaining())
	await runRequiredCommand(runtime, ["sh", "-c", provision()], remaining())
	for (const file of packageFiles.filter((path) => path.startsWith("dist/") && path.endsWith(".mjs"))) {
		// upload the guest bundle built into the release package
		const contents = readPackageFile(file)
		const archive = `/opt/health-code/${file.slice("dist/".length)}.gz`
		await bounded(() => providerRequest(runtime.files.write(archive, gzipSync(contents))), remaining())
		await runRequiredCommand(runtime, ["gzip", "-df", archive], remaining())
	}

	// enable trusted guest tools and check out the inspected repository
	await runRequiredCommand(runtime, ["chmod", "-R", "a+rX", "/opt/health-code"], remaining())
	try {
		return (
			await runRequiredCommand(
				runtime,
				["sh", "-c", checkout, "checkout", repositoryUrl, operation.revision ?? revision ?? ""],
				remaining(),
			)
		).trim()
	} catch (error) {
		// report unavailable repositories separately from provider failures
		if (error instanceof InspectionError && error.code === "sandbox-command") {
			throw new InspectionError(
				"repository-unavailable",
				"The sandbox could not clone the repository at that commit. Check that it is public and try again.",
			)
		}
		throw error
	}
}

/**
 * Replaces the runtime's allowlist within the operation's time and reads it back to confirm the provider holds exactly
 * that policy.
 */
export async function replacePolicy(runtime: Runtime, hosts: readonly string[], operation: Operation): Promise<void> {
	// bound each provider request by the time left. the provider's calls take no deadline of their own
	const remaining = remainingOperation(operation)
	const setPolicy = (): Promise<unknown> =>
		providerRequest(runtime.egress.setPolicy({ mode: "allowlist", allowedHosts: [...hosts], deniedHosts: [] }))
	await bounded(setPolicy, remaining())
	const info = await bounded(() => providerRequest(runtime.refreshInfo()), remaining())

	// confirm the policy the provider reports, unless the operation ended meanwhile
	remaining()
	confirmNetworkPolicy(hosts, info.egressPolicy)
}

/**
 * Waits within the operation's time until the gateway enforces a confirmed policy, by the hosts it must admit and drop.
 */
export async function awaitPolicy(
	runtime: Runtime,
	hosts: { reachable: string; refused?: string },
	operation: Operation,
): Promise<void> {
	const tries = String(builtInLimits.policyWaitMs / 1000)
	await runRequiredCommand(
		runtime,
		["sh", "-c", policyProbe, "await-policy", hosts.reachable, hosts.refused ?? "", tries],
		operation,
	)
}
