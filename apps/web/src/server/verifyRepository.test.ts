import { expect, test } from "bun:test"
import { createFakeSandboxProvider, type InspectionEvent, inspectRepository } from "health-code"
import { replayRepositoryUrl as repository } from "../report.ts"
import { Inspections } from "./executeInspection.ts"
import { replay, createTestSite as site, waitFor } from "./fixtures/createTestSite.ts"
import type { InspectionOutput } from "./publishReport.ts"
import { InspectionStore } from "./storeInspections.ts"
import { createRepositoryLookup } from "./verifyRepository.ts"

test("GitHub checks visibility and uses the inspected license on mixed-language repositories", async () => {
	for (const license of ["MIT", "AGPL-3.0", "GPL-2.0-only", "MPL-2.0", "NOASSERTION", "BUSL-1.1", null]) {
		const request = Object.assign(
			async (input: RequestInfo | URL) => {
				const url = new URL(String(input))

				// require the license lookup to target the inspected commit
				if (url.pathname.endsWith("/license")) {
					expect(url.searchParams.get("ref")).toBe("a".repeat(40))
					return Response.json({ license: { spdx_id: license } })
				}
				return Response.json({ private: false, language: "Python", license: { spdx_id: "MIT" } })
			},
			{ preconnect: fetch.preconnect },
		)

		// compare publication eligibility with the recognized open source licenses
		const lookup = createRepositoryLookup({ request })
		await lookup.verify(repository)
		expect(await lookup.license({ url: repository, commit: "a".repeat(40) })).toBe(
			["MIT", "AGPL-3.0", "GPL-2.0-only", "MPL-2.0"].includes(license ?? "") ? license : null,
		)
	}

	// exercise unavailable, private and internal repositories
	for (const [status, isPrivate, visibility] of [
		[404, false],
		[429, false],
		[200, true, "private"],
		[200, false, "internal"],
	] as const) {
		const request = Object.assign(async () => Response.json({ private: isPrivate, visibility }, { status }), {
			preconnect: fetch.preconnect,
		})
		await expect(createRepositoryLookup({ request }).verify(repository)).rejects.toThrow(
			status === 429 ? "try again" : "public",
		)
	}
})

test("unlicensed reports hide patch bytes and raw details through HTTP and SSE", async () => {
	const store = new InspectionStore(":memory:")
	const source = {
		...replay,
		license: async (): Promise<string | null> => {
			throw new Error("lookup unavailable")
		},
	}

	// complete an inspection whose license lookup fails
	const inspections = new Inspections(store, source)
	await inspections.start()
	const id = inspections.submit(repository)
	await waitFor(() => store.row(id)?.state === "complete")

	// reuse the fixture patch as raw output to test both disclosure paths
	const output = await replay.inspect(repository, () => {})
	const patch = output.report.upgrades[0]?.patches[0]
	if (!patch) {
		throw new Error("Missing Patch")
	}
	store.append(id, {
		version: 1,
		inspectionId: "fixture",
		sequence: 100,
		timestamp: new Date().toISOString(),
		type: "detail",
		stepId: "step",
		stream: "stdout",
		text: patch.mailbox,
		truncated: false,
	})

	// examine the page and resumed event stream for patch disclosures
	const app = site(store)
	const html = await (await app.request("/r/" + id)).text()
	const stream = await (await app.request("/api/inspections/" + id + "/events?after=99")).text()

	// require both public responses to hide the private patch evidence
	for (const body of [html, stream]) {
		expect(body).toContain("Output hidden because no open source license was verified.")
		expect(body).not.toContain(patch.mailbox)
		expect(body).not.toContain(patch.prompt)
		expect(body).not.toContain(patch.digest)
	}

	// check the digest download directly as well
	expect((await app.request("/patches/" + patch.digest + ".patch")).status).toBe(404)
	store.database.close()
})

test("an unlicensed repository's failed detection shows the fixed reason and hides the Guest output", async () => {
	const store = new InspectionStore(":memory:")
	const stderr = `SyntaxError: JSON Parse error: Unexpected token '}' in { "name": "unlicensed-app", }`

	// a Guest that prints that stderr on detection
	const sandboxProvider = createFakeSandboxProvider({
		commit: "a".repeat(40),
		commands: [{ argv: ["node", "/opt/health-code/project.mjs", "detect"], result: { exitCode: 1, stderr } }],
	})

	// run the engine on an unlicensed repository
	const source = {
		...replay,
		license: async (): Promise<string | null> => null,
		inspect: async (repositoryUrl: string, emit: (event: InspectionEvent) => void): Promise<InspectionOutput> => ({
			report: await inspectRepository({ repositoryUrl, onEvent: emit, sandboxProvider }),
		}),
	}

	// finish an inspection whose detection quotes the repository's package.json
	const inspections = new Inspections(store, source)
	await inspections.start()
	const id = inspections.submit(repository)
	await waitFor(() => store.row(id)?.state === "complete")

	// read the public page and the event stream
	const app = site(store)
	const html = await (await app.request("/r/" + id)).text()
	const stream = await (await app.request("/api/inspections/" + id + "/events")).text()

	// show the fixed reason, and the Guest's output in neither response
	for (const body of [html, stream]) {
		expect(body).not.toContain("unlicensed-app")
	}
	expect(html).toContain("A project command failed. Its output is in the log.")
	store.database.close()
})

test("failed visibility verification terminates the stream before inspection", async () => {
	const store = new InspectionStore(":memory:")
	const inspections = new Inspections(store, replay)
	await inspections.start()

	// submit a repository outside the replay fixture
	const id = inspections.submit("https://github.com/example/missing")
	await waitFor(() => store.row(id)?.state === "failed")
	expect(store.publicEvents(id, 0)).toHaveLength(0)

	// verify both the stream and the page expose the failure
	const app = site(store)
	expect(await (await app.request("/api/inspections/" + id + "/events")).text()).toContain("data: failed")
	expect(await (await app.request("/r/" + id)).text()).toContain("Inspection failed")
	store.database.close()
})

test("a head lookup ends at its own deadline however many slow redirects GitHub sends", async () => {
	// answer each read after 40 ms: three renames, then the record, then the branch head
	let readCount = 0
	const slowRedirects = ((input: string, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))

			// answer 40 ms after the request
			setTimeout(() => {
				const hop = readCount++
				if (String(input).includes("/git/ref/heads/")) {
					resolve(Response.json({ object: { sha: "b".repeat(40) } }))
				} else if (hop < 3) {
					// redirect the first three record reads
					const location = `https://api.github.com/repos/example/moved-${hop}`
					resolve(new Response(null, { status: 301, headers: { location } }))
				} else {
					resolve(Response.json({ id: 1, size: 1, private: false, visibility: "public", default_branch: "main" }))
				}
			}, 40)
		})) as unknown as typeof fetch

	// check that each read fits its own header time while the whole lookup stops at its deadline
	const lookup = createRepositoryLookup({ request: slowRedirects, headerTimeoutMs: 100, resolveTimeoutMs: 100 })
	const started = Date.now()
	await expect(lookup.resolve?.(repository)).rejects.toThrow("GitHub could not verify the repository right now.")
	expect(Date.now() - started).toBeLessThan(180)
})
