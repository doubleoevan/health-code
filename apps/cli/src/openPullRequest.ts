import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import {
	builtInLimits,
	isExactVersion,
	type ModelRequestSandboxInspectionReport,
	packageManagerDisplayNames,
} from "health-code"
import { UserError } from "./userError.ts"

type Upgrade = ModelRequestSandboxInspectionReport["upgrades"][number]
type PackageManager = ModelRequestSandboxInspectionReport["packageManager"]
export type RunCommand = (file: string, args: string[]) => Promise<string>

// the committer for patches applied by the command. the checkout's hooks stay off while it holds model-written code
const gitSettings = [
	...["-c", "core.hooksPath=/dev/null"],
	...["-c", "user.name=Health Code", "-c", "user.email=health-code@users.noreply.github.com"],
]

/**
 * Applies an upgrade's tested patches on a new branch of the current checkout and opens or updates its pull request.
 */
export async function openPullRequest({
	upgrade,
	output,
	packageManager,
	baseBranch,
	run = runCommand,
}: {
	upgrade: Upgrade
	output: string
	packageManager?: PackageManager
	baseBranch?: string
	run?: RunCommand
}): Promise<string> {
	// apply the upgrade patch before any feature patch built on it
	const patches = [...upgrade.patches].sort(
		(first, second) => Number(first.role !== "upgrade") - Number(second.role !== "upgrade"),
	)
	const baseCommit = patches[0]?.base
	if (!baseCommit) {
		throw new UserError(`${upgrade.dependency} ${upgrade.to} has no tested patch to open a pull request with.`)
	}

	// keep an open pull request from the branch name without the base when it targets the same base, so an earlier
	// release's repair is updated in place
	const branchWithoutBase = toPatchBranch(upgrade)
	const earlierPullRequest = baseBranch ? await readOpenPullRequest(run, { branch: branchWithoutBase, baseBranch }) : ""
	const branch = earlierPullRequest ? branchWithoutBase : toPatchBranch(upgrade, baseBranch)

	// start the branch at the commit the patches were tested on
	await run("git", [...gitSettings, "switch", "--force-create", branch, baseCommit])
	try {
		// a patch that fails here met base branch changes since its check, so the check has to run again
		for (const patch of patches) {
			await run("git", [...gitSettings, "am", join(output, patch.filename)]).catch((): never => {
				const target = baseBranch ?? "the default branch"
				throw new UserError(
					`The tested patch no longer applies to ${target}. It was tested on ${baseCommit}. Run the check again.`,
				)
			})
		}

		// replace the branch from an earlier run of the same upgrade on the same base
		await run("git", [...gitSettings, "push", "--force", "origin", branch])
	} catch (error) {
		// clear an unfinished patch so the next run can switch branches
		await run("git", [...gitSettings, "am", "--abort"]).catch(() => undefined)
		throw error
	} finally {
		// return the checkout to the commit the job started on
		await run("git", [...gitSettings, "checkout", "-"])
	}
	const pullRequestTitle = `Upgrade ${upgrade.dependency} to ${upgrade.to}`
	const pullRequestBody = toPullRequestDescription(upgrade, packageManager)

	// open a pull request unless the branch already has one
	const pullRequestNumber = earlierPullRequest || (await readOpenPullRequest(run, { branch }))
	if (!pullRequestNumber) {
		const baseOption = baseBranch ? ["--base", baseBranch] : []
		const fields = ["--title", pullRequestTitle, "--body", pullRequestBody]
		await run("gh", ["pr", "create", "--head", branch, ...baseOption, ...fields])
		return branch
	}

	// replace the earlier run's results
	const pullRequestPath = `repos/{owner}/{repo}/pulls/${pullRequestNumber}`
	const baseField = baseBranch ? ["--raw-field", `base=${baseBranch}`] : []
	const pullRequestFields = ["--raw-field", `title=${pullRequestTitle}`, "--raw-field", `body=${pullRequestBody}`]
	await run("gh", ["api", "--method", "PATCH", pullRequestPath, ...pullRequestFields, ...baseField])
	return branch
}

// find a branch's open pull request into the base when one is given. the owner filter leaves out forks with the same
// branch name
async function readOpenPullRequest(
	run: RunCommand,
	{ branch, baseBranch }: { branch: string; baseBranch?: string },
): Promise<string> {
	const baseFilter = baseBranch ? `&base=${encodeURIComponent(baseBranch)}` : ""
	const query = `repos/{owner}/{repo}/pulls?state=open&head={owner}:${encodeURIComponent(branch)}${baseFilter}`
	return (await run("gh", ["api", query, "--jq", ".[0].number // empty"])).trim()
}

/**
 * Checks that a branch name follows git check-ref-format and cannot be read as a command option.
 */
export function isBranchName(name: string): boolean {
	// reject ASCII control characters, space and the characters git keeps for revision syntax
	const hasForbiddenCharacter = [...name].some((character) => character <= " " || character === "\u007f")
	if (hasForbiddenCharacter || /[~^:?*[\\]|\.\.|@\{/.test(name)) {
		return false
	}

	// reject an empty component, one that starts with a dot or ends in .lock, a trailing dot, the name @ and a leading dash
	const components = name.split("/")
	const isComponentValid = (component: string): boolean => Boolean(component) && !/^\.|\.lock$/.test(component)
	const isNameValid = name.length <= 255 && name !== "@" && !name.startsWith("-") && !name.endsWith(".")
	return isNameValid && components.every(isComponentValid)
}

/**
 * Names the branch that holds an upgrade's tested patches, under the base branch it targets when one is given.
 */
export function toPatchBranch({ dependency, to }: Pick<Upgrade, "dependency" | "to">, baseBranch?: string): string {
	const name = `${dependency}-${to}`.replace(/[^a-z0-9.]+/gi, "-").replace(/^-|-$/g, "")
	return baseBranch ? `health-code/${baseBranch}/${name}` : `health-code/${name}`
}

// describe the result only with values the library sets
function toPullRequestDescription(
	{ verdict, install, typecheck, tests }: Upgrade,
	packageManager?: PackageManager,
): string {
	return [
		"[Health Code](https://runhealthcode.dev) tried this upgrade in a [Runta](https://runta.com) sandbox and retested the patch in a fresh checkout.",
		"",
		`- Verdict: ${verdict}`,
		`- Install: ${install.status}`,
		`- Typecheck: ${typecheck.status}`,
		`- Tests: ${tests.status}`,
		...toLockfileLine(packageManager),
		"",
		"[Add it to another repository](https://github.com/doubleoevan/health-code#ci-setup)",
	].join("\n")
}

// say which package manager version wrote the lockfile, from a fixed name and a version number
function toLockfileLine(packageManager?: PackageManager): string[] {
	if (!packageManager || !("name" in packageManager) || !isExactVersion(packageManager.version)) {
		return []
	}
	const lockfileLine = `- Lockfile written by ${packageManagerDisplayNames[packageManager.name]} ${packageManager.version}`
	if (packageManager.source === "declared") {
		return [`${lockfileLine}, the version this repository declares.`]
	}

	// append the library's fallback reason
	const reason = packageManager.fallbackReason ? `, because ${packageManager.fallbackReason}` : ""
	return [`${lockfileLine}, bundled with Health Code${reason}.`]
}

// git reaches GitHub through the checkout's own credential. git am applies a model-written patch, so neither tool sees other variables
const commandVariables = [
	...["PATH", "HOME", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK"],
	...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"],
]
const githubVariables = ["GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR"]

/**
 * Picks the variables git or gh needs from the job's environment.
 */
function toCommandEnvironment(file: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const names = file === "gh" ? [...commandVariables, ...githubVariables] : commandVariables
	return Object.fromEntries(
		names.flatMap((name) => (environment[name] === undefined ? [] : [[name, environment[name]]])),
	)
}

const execute = promisify(execFile)

// name the missing tool or sign-in when a command fails or stalls
async function runCommand(file: string, args: string[]): Promise<string> {
	try {
		const { stdout } = await execute(file, args, {
			timeout: builtInLimits.gitCommandMs,
			env: toCommandEnvironment(file),
		})
		return stdout
	} catch {
		const subcommand = args.find((argument) => !argument.startsWith("-") && !argument.includes("=")) ?? ""

		// point at the GitHub setting that blocks pull requests from Actions
		const actionsHint =
			file === "gh" ? " In GitHub Actions, allow it to create pull requests under Settings, Actions, General." : ""
		throw new UserError(
			`${file} ${subcommand} failed. Run --pull-request from a full checkout of the repository with git and gh signed in.${actionsHint}`,
		)
	}
}
