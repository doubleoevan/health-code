import { InspectionError } from "../contracts.ts"

export const registryHosts = ["registry.npmjs.org", "registry.yarnpkg.com"] as const
export function validateRegistryHosts(hosts: readonly string[]): void {
	if (!hosts.length || hosts.some((host) => !registryHosts.some((registry) => registry === host))) {
		throw new InspectionError("policy", "Unsupported registry policy")
	}
}
export function confirmNetworkPolicy(
	hosts: readonly string[],
	policy: { mode: string; allowedHosts: readonly string[]; deniedHosts: readonly string[] },
): void {
	if (
		// require the observed allowlist and policy mode to match the request
		policy.mode !== "allowlist" ||
		policy.deniedHosts.length ||
		JSON.stringify([...hosts].sort()) !== JSON.stringify([...policy.allowedHosts].sort())
	) {
		throw new InspectionError("policy", "Sandbox network policy mismatch")
	}
}

// the hosts provisioning reaches beyond the image's package mirrors
export const provisioningHosts = ["registry.npmjs.org", "github.com"]
const hostnameGrammar = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * Lists the hosts provisioning may reach: the image's apt mirrors, the npm registry and GitHub.
 */
export function toProvisioningHosts(aptSources: string): string[] {
	// read one-line `deb` entries and deb822 `URIs:` fields
	const uris = [
		...[...aptSources.matchAll(/^[ \t]*deb(?:-src)?[ \t]+(?:\[[^\]\n]*\][ \t]+)?(\S+)/gm)].map((match) => match[1]),
		...[...aptSources.matchAll(/^[ \t]*URIs:[ \t]*(.+)$/gim)].flatMap((match) => match[1]?.trim().split(/\s+/) ?? []),
	]

	// keep the host of each web address
	const mirrors = new Set<string>()
	for (const uri of uris) {
		const url = URL.parse(uri ?? "")
		if (!url || !["http:", "https:"].includes(url.protocol)) {
			continue
		}

		// reject the image when an address names a port or a host outside the hostname grammar
		if (url.port || !hostnameGrammar.test(url.hostname)) {
			throw new InspectionError("policy", "The sandbox image names a package mirror outside the hostname grammar")
		}
		mirrors.add(url.hostname)
	}

	// require one to eight mirrors beside the provisioning hosts
	if (mirrors.size < 1 || mirrors.size > 8) {
		throw new InspectionError("policy", "The sandbox image names no package mirror, or more than eight")
	}
	return [...mirrors, ...provisioningHosts]
}
