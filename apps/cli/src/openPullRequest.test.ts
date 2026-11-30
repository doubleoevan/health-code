import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { isBranchName, openPullRequest, type RunCommand, toPatchBranch } from "./openPullRequest.ts"

type Upgrade = Parameters<typeof openPullRequest>[0]["upgrade"]

const upgrade = {
	dependency: "widget",
	to: "2.0.0",
	verdict: "Fixed",
	install: { status: "passed" },
	typecheck: { status: "passed" },
	tests: { status: "passed" },
	patches: [{ role: "upgrade", base: "abc123", filename: "upgrade.patch" }],
} as unknown as Upgrade

// replace git and gh with scripts that record their environment, and fail any call with the failing subcommand
async function withStubTools<T>(work: (folder: string) => Promise<T>, failingSubcommand = "none"): Promise<T> {
	const folder = await mkdtemp(join(tmpdir(), "health-code-tools-"))
	try {
		// append each call's name and environment to one log
		for (const tool of ["git", "gh"]) {
			const script = join(folder, tool)
			const log = `{ echo "== ${tool} $1"; /usr/bin/env; } >> "${folder}/environment.log"`
			await writeFile(script, `#!/bin/sh\n${log}\ncase " $* " in *" ${failingSubcommand} "*) exit 1;; esac\n`)
			await chmod(script, 0o755)
		}

		// run the work, then remove the stubs and their log
		return await work(folder)
	} finally {
		await rm(folder, { recursive: true, force: true })
	}
}

test("git and gh see only the variables they need", async () => {
	const savedEnvironment = { ...process.env }
	try {
		// put the stubs first on PATH beside a token for each kind of secret
		await withStubTools(async (folder) => {
			Object.assign(process.env, {
				PATH: `${folder}:/usr/bin:/bin`,
				RUNTA_TOKEN: "rt_should_not_leak",
				MODEL_API_KEY: "model-key-should-not-leak",
				HEALTH_CODE_MODEL_HOST: "https://models.example.test",
				GH_TOKEN: "gh-token-for-gh-only",
			})
			await openPullRequest({ upgrade, output: folder })

			// read each command's environment
			const log = await readFile(join(folder, "environment.log"), "utf8")
			const sections = log.split("== ").filter(Boolean)
			const gitSections = sections.filter((section) => section.startsWith("git "))
			const ghSections = sections.filter((section) => section.startsWith("gh "))

			// keep every secret out of both tools
			assert.ok(gitSections.length >= 4 && ghSections.length === 2)
			assert.ok(!/RUNTA_TOKEN|MODEL_API_KEY|HEALTH_CODE_MODEL_HOST/.test(log))

			// give the GitHub token to gh only
			assert.ok(gitSections.every((section) => !section.includes("GH_TOKEN")))
			assert.ok(ghSections.every((section) => section.includes("GH_TOKEN=gh-token-for-gh-only")))
		})
	} finally {
		process.env = savedEnvironment
	}
})

test("a patch git am rejects names the base branch and the tested commit without sign-in advice", async () => {
	const savedEnvironment = { ...process.env }
	try {
		await withStubTools(async (folder) => {
			process.env.PATH = `${folder}:/usr/bin:/bin`
			const opening = openPullRequest({ upgrade, output: folder, baseBranch: "release/1.x" })
			await assert.rejects(opening, (error: Error) => {
				assert.equal(
					error.message,
					"The tested patch no longer applies to release/1.x. It was tested on abc123. Run the check again.",
				)
				return !/signed in/.test(error.message)
			})
		}, "am")
	} finally {
		process.env = savedEnvironment
	}
})

// record each command, and answer gh's open pull request query from the given pull requests as GitHub filters them
function toRecordingRun(openPullRequests: { number: number; head: string; base: string }[]): {
	run: RunCommand
	commands: string[]
} {
	const commands: string[] = []
	const run = async (file: string, args: string[]): Promise<string> => {
		// keep each command without the committer settings, and answer only the lookup
		commands.push([file, ...args].filter((argument) => !/^(-c|(core|user)\..*)$/.test(argument)).join(" "))
		if (file !== "gh" || !args.includes("--jq")) {
			return ""
		}

		// match the head with its owner prefix, and the base when the query names one
		const search = new URLSearchParams(args[1]?.split("?")[1])
		const base = search.get("base")
		const match = openPullRequests.find(
			(pullRequest) => search.get("head") === `{owner}:${pullRequest.head}` && (!base || base === pullRequest.base),
		)
		return match ? String(match.number) : ""
	}
	return { run, commands }
}

test("a pull request against release/1.x is created and updated on that base's own branch", async () => {
	// answer the open pull request query with nothing, then with an earlier run's pull request
	const branch = "health-code/release/1.x/widget-2.0.0"
	for (const openPullRequests of [[], [{ number: 12, head: branch, base: "release/1.x" }]]) {
		const { run, commands } = toRecordingRun(openPullRequests)
		const pushed = await openPullRequest({ upgrade, output: "/output", baseBranch: "release/1.x", run })

		// push and look up a branch that names the base, so a repair for main keeps its own
		assert.equal(pushed, branch)
		assert.ok(commands.includes(`git push --force origin ${branch}`), commands.join("\n"))
		assert.ok(commands.some((command) => command.includes(`head={owner}:${encodeURIComponent(branch)}`)))

		// find the base in the create call or the update call
		const last = commands.at(-1) ?? ""
		assert.ok(last.includes(openPullRequests.length ? "--raw-field base=release/1.x" : "--base release/1.x"), last)
	}

	// keep the plain branch when no base is given
	assert.equal(toPatchBranch(upgrade), "health-code/widget-2.0.0")
	assert.equal(toPatchBranch(upgrade, "release@2026"), "health-code/release@2026/widget-2.0.0")
})

test("an open pull request on the branch name without the base is updated in place when it targets the same base", async () => {
	const { run, commands } = toRecordingRun([{ number: 9, head: "health-code/widget-2.0.0", base: "main" }])
	const branch = await openPullRequest({ upgrade, output: "/output", baseBranch: "main", run })

	// push the new patch to the earlier branch and update its pull request without opening another
	assert.equal(branch, "health-code/widget-2.0.0")
	assert.ok(commands.includes("git switch --force-create health-code/widget-2.0.0 abc123"), commands.join("\n"))
	assert.ok(commands.includes("git push --force origin health-code/widget-2.0.0"))
	assert.ok(!commands.some((command) => command.startsWith("gh pr create")))
	assert.ok((commands.at(-1) ?? "").startsWith("gh api --method PATCH repos/{owner}/{repo}/pulls/9"))
})

test("an open pull request on the branch name without the base is left alone when it targets another base", async () => {
	const { run, commands } = toRecordingRun([{ number: 9, head: "health-code/widget-2.0.0", base: "release/1.x" }])
	const branch = await openPullRequest({ upgrade, output: "/output", baseBranch: "main", run })

	// open a new pull request from the base's own branch
	assert.equal(branch, "health-code/main/widget-2.0.0")
	assert.ok(commands.includes("git push --force origin health-code/main/widget-2.0.0"), commands.join("\n"))
	assert.ok((commands.at(-1) ?? "").startsWith("gh pr create --head health-code/main/widget-2.0.0 --base main"))
	assert.ok(!commands.some((command) => command.includes("pulls/9")))
})

test("a branch name follows git's rules and never reads as an option", () => {
	for (const name of [
		"main",
		"release/1.x",
		"renovate/widget-2.x",
		"v1.2_hotfix",
		"release@2026",
		"función/ñ",
		"a#b",
	]) {
		assert.ok(isBranchName(name), name)
	}

	// reject what git check-ref-format rejects, and a leading dash
	const rejected = ["-x", "--base=main", "a..b", "a//b", "main.lock", "release/", "a b", "a@{1}", "", "a~1", "@"]
	const characters = [
		"a^b",
		"a:b",
		"a?b",
		"a*b",
		"a[b",
		"a\\b",
		"a\tb",
		"a\u007fb",
		".hidden",
		"a/.b",
		"a/b.lock/c",
		"a.",
	]
	for (const name of [...rejected, ...characters, "/a"]) {
		assert.ok(!isBranchName(name), name)
	}
})

test("a gh command that fails names the sign-in and the Actions setting", async () => {
	const savedEnvironment = { ...process.env }
	try {
		await withStubTools(async (folder) => {
			process.env.PATH = `${folder}:/usr/bin:/bin`
			await assert.rejects(openPullRequest({ upgrade, output: folder }), {
				message:
					"gh api failed. Run --pull-request from a full checkout of the repository with git and gh signed in. In GitHub Actions, allow it to create pull requests under Settings, Actions, General.",
			})
		}, "api")
	} finally {
		process.env = savedEnvironment
	}
})
