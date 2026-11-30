import assert from "node:assert/strict"
import { test } from "node:test"
import { InspectionError } from "../src/contracts.ts"
import { listUpgrades } from "../src/index.ts"
import { builtInLimits } from "../src/limitSettings.ts"
import { executeCommand, type SandboxRuntimeState } from "../src/sandbox/executeCommand.ts"
import { createFakeGithub } from "../src/upgrades/createFakeGithub.ts"
import { readBoundedText } from "../src/upgrades/readBoundedJson.ts"
import { type GithubSession, requestGithubApi, toAbortError } from "../src/upgrades/requestGithubApi.ts"
import { fakeRepositoryUrl, toFakeRepository } from "./readFixtureProject.ts"

const emptyObservation = { complete: true, findings: [] }

test("the observer gets its own five minutes after an install that used all of its limit", async () => {
	// record the time each command is given
	const timeouts: Record<string, number> = {}
	const runtime = {
		exec: async (argv: string[], { timeoutSecs }: { timeoutSecs: number }) => {
			timeouts[argv.includes("/opt/health-code/observe.mjs") ? "observer" : "install"] = timeoutSecs
			const stdout = argv.includes("/opt/health-code/observe.mjs")
				? JSON.stringify({ connections: emptyObservation, files: emptyObservation })
				: ""
			return {
				exitCode: 0,
				stdoutText: stdout,
				stderrText: "",
				durationMs: 1,
				stdoutTruncated: false,
				stderrTruncated: false,
			}
		},
	} as unknown as SandboxRuntimeState["runtime"]
	const instance: SandboxRuntimeState = {
		runtime,
		locked: true,
		updating: false,
		commands: 0,
		hosts: [],
		observations: new Map(),
	}

	// give the install one second, as if the rest of its limit were spent
	await executeCommand(instance, { argv: ["npm", "install"], timeoutMs: 1000, observe: true })
	assert.equal(timeouts.install, 1)
	assert.equal(timeouts.observer, builtInLimits.observerMs / 1000)
})

test("headers that never arrive fail as a GitHub timeout", async () => {
	// answer only when aborted
	const session: GithubSession = {
		repository: "example/project",
		request: ((_url: string, init?: RequestInit) =>
			new Promise((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
			)) as typeof fetch,
		signal: new AbortController().signal,
		requestCount: 0,
	}
	const timers = globalThis.setTimeout
	globalThis.setTimeout = ((callback: () => void) => timers(callback, 0)) as typeof setTimeout
	try {
		const error = await requestGithubApi(session, { path: "/repos/example/project", accept: "application/json" }).then(
			() => assert.fail("expected a timeout"),
			(failure: unknown) => failure,
		)
		assert.ok(error instanceof InspectionError)
		assert.equal(error.message, "GitHub sent no response within 30 seconds. Try again in a minute.")
	} finally {
		globalThis.setTimeout = timers
	}
})

test("a GitHub read that runs out of time names its limit and the bytes it received", async () => {
	// read 3 MiB of a body, then pass the deadline
	const progress = { bytesRead: 0 }
	const chunk = new Uint8Array(1024 * 1024)
	const body = new ReadableStream<Uint8Array>({
		start: (controller) => {
			for (let index = 0; index < 3; index++) {
				controller.enqueue(chunk)
			}
			controller.close()
		},
	})
	await readBoundedText(new Response(body), { maxBytes: 16 * 1024 * 1024, progress })
	const githubTimeoutSignal = AbortSignal.abort(new DOMException("timed out", "TimeoutError"))
	const signal = AbortSignal.any([new AbortController().signal, githubTimeoutSignal])
	assert.equal(
		toAbortError({ signal, bytesRead: progress.bytesRead, githubTimeoutSignal }).message,
		"Reading the repository from GitHub reached the limits.timeouts.github limit after 3.0 MiB.",
	)

	// leave the GitHub read limit out when the caller's own deadline passed first
	const callerDeadline = AbortSignal.abort(new DOMException("timed out", "TimeoutError"))
	assert.equal(
		toAbortError({
			signal: callerDeadline,
			bytesRead: progress.bytesRead,
			githubTimeoutSignal: AbortSignal.timeout(60_000),
		}).message,
		"Reading the repository from GitHub took too long after 3.0 MiB.",
	)
})

test("an upgrade menu whose GitHub reads reach their own limit names limits.timeouts.github", async () => {
	const stall = (_url: URL, init: RequestInit): Promise<Response> =>
		new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
	const github = createFakeGithub({ repositories: { "example/project": toFakeRepository("npm") }, intercept: stall })
	const limits = { timeouts: { github: 300 } }
	const error = await listUpgrades({ repositoryUrl: fakeRepositoryUrl, limits, request: github.request }).then(
		() => assert.fail("expected a deadline"),
		(reason: unknown) => reason,
	)
	assert.ok(error instanceof InspectionError)
	assert.equal(error.code, "deadline")
	assert.match(error.message, /^Reading the repository from GitHub reached the limits\.timeouts\.github limit after/)
})
