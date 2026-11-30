import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createSandboxProvider } from "../src/sandbox/createSandboxProvider.ts"
import { toProvisioningHosts } from "../src/sandbox/networkPolicy.ts"
import { prepareRepository, replacePolicy } from "../src/sandbox/prepareRepository.ts"
import { packageManagerInstallScript, policyProbe, provision } from "../src/sandbox/provision.ts"
import type { Runtime } from "../src/sandbox/requestRuntime.ts"

// answer the sdk and the provider's own reads with one runtime record
function createRuntimeApi(record: Record<string, unknown>): { fetch: typeof fetch; created: unknown[] } {
	const created: unknown[] = []
	const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
		const request = input instanceof Request ? input : new Request(String(input), init)

		// record each create request and answer every read with the record
		if (request.method === "POST" && new URL(request.url).pathname === "/v2/runtimes") {
			created.push(await request.json())
		}
		return Response.json({ data: { id: randomUUID(), display_name: "fixture", status: "running", ...record } })
	}) as typeof fetch
	return { fetch: fakeFetch, created }
}

const closed = { ingress_specs: [], egress_policy: { mode: "allowlist", allowed_hosts: [] }, secret_configuration: [] }

test("the repository runtime is created with no ingress and an empty allowlist", async () => {
	const api = createRuntimeApi(closed)
	const provider = createSandboxProvider({ token: "rt_fixture", fetch: api.fetch })
	await provider.createSandbox(`health-code-${randomUUID()}`, { timeoutMs: 5000 })
	assert.deepEqual(api.created, [
		{
			egress_policy: { mode: "allowlist", allowed_hosts: [] },
			ingress_specs: [],
			name: (api.created[0] as { name: string }).name,
			resources: { limits: { memory_mib: 16384 }, requests: { memory_mib: 16384, vcpus: 4 } },
		},
	])
})

test("a runtime that starts with network access is rejected", async () => {
	for (const record of [
		{ ...closed, egress_policy: { mode: "denylist", denied_hosts: [] } },
		{ ...closed, egress_policy: { mode: "allowlist", allowed_hosts: ["example.com"] } },
		{ ...closed, ingress_specs: [{ port: 8080 }] },
	]) {
		const provider = createSandboxProvider({ token: "rt_fixture", fetch: createRuntimeApi(record).fetch })
		await assert.rejects(provider.createSandbox(`health-code-${randomUUID()}`, { timeoutMs: 5000 }), /policy|ingress/i)
	}
})

test("provisioning reaches only the image's mirrors, the npm registry and GitHub", () => {
	const oneLine = [
		"deb http://archive.ubuntu.com/ubuntu noble main",
		"# deb http://commented.example.com/ubuntu noble main",
		"deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu.gpg] https://security.ubuntu.com/ubuntu noble-security main",
		"deb-src http://archive.ubuntu.com/ubuntu noble main",
	].join("\n")
	assert.deepEqual(toProvisioningHosts(oneLine), [
		"archive.ubuntu.com",
		"security.ubuntu.com",
		"registry.npmjs.org",
		"github.com",
	])

	// read every address of a deb822 source
	const deb822 =
		"Types: deb\nURIs: http://deb.debian.org/debian https://deb.debian.org/debian-security\nSuites: bookworm\n"
	assert.deepEqual(toProvisioningHosts(deb822), ["deb.debian.org", "registry.npmjs.org", "github.com"])

	// skip non-web schemes, and reject an address outside the hostname grammar or with a port
	assert.throws(() => toProvisioningHosts("deb file:/srv/repo ./\n"), /names no package mirror, or more than eight/)
	for (const source of ["deb http://10.0.0.1/ubuntu noble main", "deb http://mirror.example.com:8080/x y z"]) {
		assert.throws(() => toProvisioningHosts(`${oneLine}\n${source}`), /outside the hostname grammar/)
	}

	// require one to eight mirrors
	assert.throws(() => toProvisioningHosts(""), /names no package mirror, or more than eight/)
	const nine = Array.from({ length: 9 }, (_, index) => `deb http://mirror${index}.example.com/ubuntu noble main`)
	assert.throws(() => toProvisioningHosts(nine.join("\n")), /names no package mirror, or more than eight/)
})

test("every provisioning download retries over HTTPS", () => {
	const script = provision()
	assert.equal(script.match(/apt-get -qq -o Acquire::Retries=3 (update|install)/g)?.length, 2)

	// rewrite the image's plain-HTTP mirrors before apt reads them
	const rewrite = script.indexOf("sed -i 's|http://|https://|g'")
	assert.ok(rewrite !== -1 && rewrite < script.indexOf("apt-get -qq -o Acquire::Retries=3 update"))

	// retry each curl download in provisioning and in the package manager install
	const downloads = [...`${script}\n${packageManagerInstallScript}`.matchAll(/(?:^|\n)\s*curl -[^\n]*/g)].map(
		(match) => match[0],
	)
	assert.ok(downloads.length >= 3)
	assert.ok(downloads.every((download) => download.includes("--retry 3 --retry-connrefused")))
})

// a runtime whose commands succeed at once, whose policy reads back as set and whose chosen calls never answer
function createStalledRuntime(stalledCall: "setPolicy" | "write"): Runtime {
	const never = (): Promise<never> => new Promise(() => {})
	let egressPolicy = { mode: "allowlist", allowedHosts: [] as string[], deniedHosts: [] as string[] }
	const command = { exitCode: 0, stderrText: "", durationMs: 1, stdoutTruncated: false, stderrTruncated: false }
	return {
		exec: async () => ({ ...command, stdoutText: "deb http://archive.ubuntu.com/ubuntu noble main\n" }),
		egress: {
			setPolicy:
				stalledCall === "setPolicy"
					? never
					: async (policy: typeof egressPolicy) => {
							egressPolicy = policy
						},
		},
		refreshInfo: async () => ({ egressPolicy }),
		files: { write: stalledCall === "write" ? never : async () => {} },
	} as unknown as Runtime
}

test("a policy change or bundle upload the provider never answers stops at the operation's time limit", async () => {
	// stop a policy change that never answers
	await assert.rejects(replacePolicy(createStalledRuntime("setPolicy"), ["github.com"], { timeoutMs: 50 }), {
		message: "Inspection interrupted",
	})

	// stop a Guest bundle upload that never answers
	const url = "https://github.com/example/project"
	await assert.rejects(
		prepareRepository({ runtime: createStalledRuntime("write"), url, operation: { timeoutMs: 200 } }),
		{
			message: "Inspection interrupted",
		},
	)
})

test("provisioning waits for the gateway to admit the npm registry before apt runs", async () => {
	// log each policy change and command in order
	const events: string[] = []
	let egressPolicy = { mode: "allowlist", allowedHosts: [] as string[], deniedHosts: [] as string[] }
	const command = { exitCode: 0, stderrText: "", durationMs: 1, stdoutTruncated: false, stderrTruncated: false }
	const runtime = {
		exec: async (argv: string[]) => {
			events.push(argv[3] === "await-policy" ? `await ${argv[4]}` : argv[2] === provision() ? "provision" : "command")
			return { ...command, stdoutText: "deb http://archive.ubuntu.com/ubuntu noble main\n" }
		},
		egress: {
			setPolicy: async (policy: typeof egressPolicy) => {
				egressPolicy = policy
				events.push("set policy")
			},
		},
		refreshInfo: async () => ({ egressPolicy }),
		files: { write: async () => {} },
	} as unknown as Runtime
	await prepareRepository({ runtime, url: "https://github.com/example/project", operation: { timeoutMs: 5000 } })

	// check that the wait sits between the policy change and provisioning
	assert.deepEqual(events.slice(0, 4), ["command", "set policy", "await registry.npmjs.org", "provision"])
})

test("the policy wait ends once the registry answers and GitHub stops answering, or fails when it never does", () => {
	// answer each host from its own call count, and skip the real sleep
	const bin = mkdtempSync(join(tmpdir(), "hc-policy-"))
	writeFileSync(
		join(bin, "curl"),
		[
			"#!/bin/sh",
			'for arg; do url="$arg"; done',
			'host=$(echo "$url" | cut -d/ -f3); count=$(($(cat "$0.$host" 2>/dev/null || echo 0) + 1)); echo "$count" > "$0.$host"',
			'case "$host" in registry.npmjs.org) test "$count" -gt "$REGISTRY_FAILURES" ;; github.com) test "$count" -le 1 ;; esac',
		].join("\n"),
	)
	writeFileSync(join(bin, "sleep"), "#!/bin/sh\n")
	chmodSync(join(bin, "curl"), 0o755)
	chmodSync(join(bin, "sleep"), 0o755)
	const probe = (registryFailures: number): ReturnType<typeof spawnSync> => {
		spawnSync("sh", ["-c", `rm -f "${bin}"/curl.*`])
		return spawnSync("sh", ["-c", policyProbe, "await-policy", "registry.npmjs.org", "github.com", "5"], {
			env: { PATH: `${bin}:/usr/bin:/bin`, REGISTRY_FAILURES: String(registryFailures) },
			encoding: "utf8",
		})
	}

	// check that the wait outlasts a lagging gateway and stops after its tries
	assert.equal(probe(1).status, 0)
	const stalled = probe(10)
	assert.equal(stalled.status, 1)
	assert.match(String(stalled.stderr), /did not take effect/)
})
