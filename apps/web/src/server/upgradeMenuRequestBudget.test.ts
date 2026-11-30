import { expect, test } from "bun:test"
import { InspectionError, type UpgradeMenu } from "health-code"
import { githubBudgetCode, maxUpgradeMenuRequests, minUpgradeMenuRequests } from "./buildUpgradeMenu.ts"
import {
	commit,
	createUpgradeMenuHarness as createHarness,
	createUpgradeMenu,
} from "./fixtures/createUpgradeMenuHarness.ts"
import type { InspectionSource } from "./inspectionSource.ts"

const resetAt = Date.parse("2099-01-01T14:32:00Z")

// count the heads the source resolves
function countResolves(): { resolve: InspectionSource["resolve"]; count: () => number } {
	let resolveCount = 0
	return {
		resolve: async (url) => {
			resolveCount++
			return { repositoryId: url, revision: commit, sizeKiB: 1 }
		},
		count: () => resolveCount,
	}
}

test("the GitHub request floor holds before a head is resolved and a small share waits for an admitted build", async () => {
	// check that a submission below the floor sends no GitHub request
	const resolves = countResolves()
	const low = await createHarness({}, { resolve: resolves.resolve, githubQuota: () => ({ remaining: 499, resetAt }) })
	expect((await low.discover("project")).status).toBe(503)
	expect(resolves.count()).toBe(0)
	low.store.database.close()

	// hold each build until the test lets it finish
	const pending = Promise.withResolvers<UpgradeMenu>()
	const budgets: (number | undefined)[] = []
	const source = {
		resolve: resolves.resolve,
		upgradeMenu: (_url: string, options: { maxGithubRequests?: number }): Promise<UpgradeMenu> => {
			budgets.push(options.maxGithubRequests)
			return pending.promise
		},
		githubQuota: () => ({ remaining: 500 + 4 * minUpgradeMenuRequests + 20, resetAt }),
	}

	// admit two menus near the floor, where the second share is too small to start
	const near = await createHarness({}, source)
	const first = await near.discover("first")
	const second = await near.discover("second")
	expect([first.status, second.status]).toEqual([202, 202])
	await Bun.sleep(5)
	expect(budgets).toEqual([minUpgradeMenuRequests + 5])

	// check that the second build starts with the share the first one freed
	pending.resolve(createUpgradeMenu("https://github.com/example/first"))
	await near.settle((await second.json()).id)
	expect(budgets).toEqual([minUpgradeMenuRequests + 5, minUpgradeMenuRequests + 5])
	near.store.database.close()
})

test("a waiting build starts when GitHub resets the count and fails with the pause at its deadline", async () => {
	// leave a share too small for an ordinary build until a reset a moment away
	const quota = { remaining: 500 + 4 * minUpgradeMenuRequests - 10, resetAt: Date.now() + 30 }
	const budgets: (number | undefined)[] = []
	const upgradeMenu: InspectionSource["upgradeMenu"] = async (url, { maxGithubRequests }) => {
		budgets.push(maxGithubRequests)
		return createUpgradeMenu(url)
	}

	// check that the build starts with a full budget once GitHub resets the count
	const reset = await createHarness({}, { upgradeMenu, githubQuota: () => quota })
	const { id } = await (await reset.discover("project")).json()
	await reset.settle(id)
	expect(reset.store.row(id)?.state).toBe("complete")
	expect(budgets).toEqual([maxUpgradeMenuRequests])
	reset.store.database.close()

	// check that a build still waiting at its deadline fails with the time the pause lifts
	const githubQuota = (): { remaining: number; resetAt: number } => ({ remaining: 590, resetAt })
	const late = await createHarness({}, { upgradeMenu, githubQuota, upgradeMenuDurationMs: 30 })
	const waiting = await late.discover("waiting")
	expect(waiting.status).toBe(202)

	// check that the build fails at its deadline and names the reset time
	const waitingId = (await waiting.json()).id
	await late.settle(waitingId)
	expect(late.store.row(waitingId)?.state).toBe("failed")
	expect(await late.page(waitingId)).toContain("New upgrade menus are paused until 14:32 UTC.")
	expect(budgets).toEqual([maxUpgradeMenuRequests])
	late.store.database.close()
})

test("a build outside the upgrade menu request budget leaves the next budgeted build's share unchanged", async () => {
	// record the budget each build receives near the floor
	const budgets: (number | undefined)[] = []
	const upgradeMenu: InspectionSource["upgradeMenu"] = async (url, { maxGithubRequests }) => {
		budgets.push(maxGithubRequests)
		return createUpgradeMenu(url)
	}
	const githubQuota = (): { remaining: number; resetAt: number } => ({
		remaining: 500 + 4 * minUpgradeMenuRequests + 20,
		resetAt,
	})
	const { inspections, store, discover, settle } = await createHarness({}, { upgradeMenu, githubQuota })

	// build one menu without a visitor, then one through the hosted site
	const unbudgeted = await inspections.upgradeMenuBuilds.discover("https://github.com/example/local")
	await settle(unbudgeted.id)
	const { id } = await (await discover("project")).json()
	await settle(id)

	// check that the hosted build gets a quarter of the requests above the floor
	expect(budgets).toEqual([maxUpgradeMenuRequests, minUpgradeMenuRequests + 5])
	store.database.close()
})

test("an untrusted repository's builds at once stop at their budget and a later ordinary menu still builds", async () => {
	// track the token's requests and the budget each large build received
	const quota = { remaining: 5000, resetAt }
	const budgets: number[] = []

	// spend the whole budget on each copy of the large repository and 21 requests on an ordinary one
	const upgradeMenu: InspectionSource["upgradeMenu"] = async (url, { maxGithubRequests = maxUpgradeMenuRequests }) => {
		if (url.includes("/monorepo")) {
			budgets.push(maxGithubRequests)
			quota.remaining -= maxGithubRequests
			throw new InspectionError(githubBudgetCode, `Reading this repository needs more than ${maxGithubRequests}.`)
		}

		// answer the ordinary repository with its menu
		quota.remaining -= 21
		return createUpgradeMenu(url)
	}
	const { store, discover, page, settle } = await createHarness({}, { upgradeMenu, githubQuota: () => quota })

	// submit six copies of the large repository at once
	const responses = await Promise.all(Array.from({ length: 6 }, (_, index) => discover(`monorepo-${index}`)))
	expect(responses.map((response) => response.status)).toEqual(Array(6).fill(202))
	for (const response of responses) {
		const { id } = await response.json()
		await settle(id)
		expect(await page(id)).toContain("Reading this repository needs more than")
	}

	// check that each build spent at most a quarter of what was left above the floor
	let remaining = 5000
	for (const budget of budgets.toSorted((left, right) => right - left)) {
		expect(budget).toBeLessThanOrEqual((remaining - 500) / 4)
		remaining -= budget
	}
	expect(budgets.length).toBe(6)
	expect(quota.remaining).toBeGreaterThan(1000)

	// check that a later ordinary menu still builds
	const ordinary = await discover("project")
	expect(ordinary.status).toBe(202)
	const { id } = await ordinary.json()
	await settle(id)
	expect(store.row(id)?.state).toBe("complete")
	store.database.close()
})
