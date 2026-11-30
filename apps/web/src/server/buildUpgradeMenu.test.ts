import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createFakeGithub, InspectionError, limitSettings, listUpgrades } from "health-code"
import {
	buildUpgradeMenuInProcess,
	githubBudgetCode,
	toBudgetedRequest,
	toUpgradeMenuFailureMessage,
	toUpgradeMenuLimits,
} from "./buildUpgradeMenu.ts"
import { defaultMaxUpgradeMenuResponseMiB } from "./launchLimits.ts"

test("the build process loads the library, reports typed failures and is ended at its time limit", async () => {
	const invalid = buildUpgradeMenuInProcess({
		request: { repositoryUrl: "https://gitlab.com/example/project" },
		onEvent: () => {},
	})
	await expect(invalid).rejects.toMatchObject({ code: "invalid-repository" })

	// check that a build that never answers ends at the limit and the next build runs
	const stalledPath = fileURLToPath(new URL("./fixtures/stalledUpgradeMenuProcess.ts", import.meta.url))
	const stalled = buildUpgradeMenuInProcess({
		request: { repositoryUrl: "https://github.com/example/project" },
		onEvent: () => {},
		entryPath: stalledPath,
		timeoutMs: 400,
	})
	await expect(stalled).rejects.toMatchObject({ code: "deadline" })
	const next = buildUpgradeMenuInProcess({ request: { repositoryUrl: "not a url" }, onEvent: () => {} })
	await expect(next).rejects.toMatchObject({ code: "invalid-repository" })
})

test("a build past its memory limit ends as a repository the upgrade menu cannot read", async () => {
	// check that a known commit offers the sandbox listing with the limit in the message
	const stalledPath = fileURLToPath(new URL("./fixtures/stalledUpgradeMenuProcess.ts", import.meta.url))
	const revision = "a".repeat(40)
	const overLimit = await buildUpgradeMenuInProcess({
		request: { repositoryUrl: "https://github.com/example/project", revision, maxMemoryMiB: 1 },
		onEvent: () => {},
		entryPath: stalledPath,
	})
	expect(overLimit.unreadable?.reason).toBe("limit")
	expect(overLimit.unreadable?.message).toBe(
		"Reading this repository took more than 1 MiB of memory. List upgrades in a sandbox instead.",
	)
	expect(overLimit.repository.commit).toBe(revision)

	// check that a build that names no commit fails
	const unpinned = buildUpgradeMenuInProcess({
		request: { repositoryUrl: "https://github.com/example/project", maxMemoryMiB: 1 },
		onEvent: () => {},
		entryPath: stalledPath,
	})
	await expect(unpinned).rejects.toMatchObject({ code: "menu-failed" })
})

test("a GitHub rate limit says when to try again and leaves out the server's token", () => {
	const libraryMessage = "GitHub's limit for this token is used up until 14:32 UTC. Try again then."
	const rateLimitError = new InspectionError("github-rate-limit", libraryMessage)
	rateLimitError.retryAt = "2099-01-01T14:32:00.000Z"
	expect(toUpgradeMenuFailureMessage(rateLimitError)).toBe(
		"GitHub is limiting requests until 14:32 UTC. Try again then.",
	)
})

test("a build sends at most its budget of GitHub requests and does not count unchanged answers or registry reads", async () => {
	// answer the first repository read unchanged and every other read in full
	let sentCount = 0
	const request = (async (input: string | URL | Request) => {
		sentCount++
		return new Response(null, { status: String(input).endsWith("/unchanged") ? 304 : 200 })
	}) as unknown as typeof fetch
	const budget = toBudgetedRequest({ request, maxGithubRequests: 2 })

	// send an unchanged read, a registry read and two GitHub reads inside the budget
	await budget.request("https://api.github.com/repos/example/project/unchanged")
	await budget.request("https://registry.npmjs.org/widget")
	await budget.request("https://api.github.com/repos/example/project")
	await budget.request("https://api.github.com/repos/example/project/git/trees/main")
	expect(budget.signal.aborted).toBe(false)

	// check that the next GitHub read is not sent and aborts the build with the budget failure
	await expect(budget.request("https://api.github.com/repos/example/project")).rejects.toMatchObject({
		code: githubBudgetCode,
	})
	expect(sentCount).toBe(4)
	expect(budget.signal.reason).toMatchObject({ code: githubBudgetCode })
	expect(toUpgradeMenuFailureMessage(budget.signal.reason)).toBe(
		"Reading this repository needs more than 2 GitHub requests, the most one upgrade menu may send right now. Click New features to try again.",
	)
})

test("the site menu lists large packages and names the 64 MiB bound for a larger record", async () => {
	// stream a registry record of the given size in MiB with one eligible release
	const encoder = new TextEncoder()
	const toRecord = (mebibytes: number): Response => {
		const chunk = new Uint8Array(1024 * 1024).fill(120)
		let sent = 0
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(encoder.encode('{"versions":{"1.99.0":{}},"padding":"')),
			pull: (controller) => {
				if (sent++ < mebibytes) {
					controller.enqueue(chunk)
					return
				}
				controller.enqueue(encoder.encode('"}'))
				controller.close()
			},
		})
		return new Response(body, { headers: { "content-type": "application/json" } })
	}

	// lock each package at 1.2.0, with records as large as the measured ones and one past the site's bound
	const sizes: Record<string, number> = {
		widget: 70,
		next: 31,
		vite: 38,
		playwright: 38,
		"@typescript-eslint/eslint-plugin": 38,
	}
	const names = Object.keys(sizes)
	const dependencies = Object.fromEntries(names.map((name) => [name, "1.2.0"]))
	const packages = Object.fromEntries(names.map((name) => [`node_modules/${name}`, { version: "1.2.0" }]))
	const files = new Map([
		["package.json", JSON.stringify({ name: "example-project", packageManager: "npm@11.11.0", dependencies })],
		["package-lock.json", JSON.stringify({ name: "example-project", lockfileVersion: 3, packages })],
	])
	const github = createFakeGithub({
		repositories: { "example/project": { files } },
		registry: (name) => toRecord(sizes[name] ?? 0),
	})

	// build the menu with the site's default limits, one registry lookup at a time
	const limits = toUpgradeMenuLimits({
		maxDurationMs: limitSettings.siteUpgradeMenuTime.defaultValue,
		maxRegistryResponseMiB: defaultMaxUpgradeMenuResponseMiB,
	})
	const upgradeMenu = await listUpgrades({
		repositoryUrl: "https://github.com/example/project",
		request: github.request,
		limits: { ...limits, registryConcurrency: 1 },
	})
	expect(upgradeMenu.skipped).toEqual(["widget: registry record is too large to read, over the 64 MiB limit"])
	expect(upgradeMenu.dependencies.map((choice) => choice.dependency).sort()).toEqual(names.slice(1).sort())
}, 60_000)
