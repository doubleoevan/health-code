import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type Step = { uses?: string; run?: string; env?: Record<string, string> }
type Job = { needs?: string | string[]; permissions?: Record<string, string>; steps: Step[] }
type Workflow = { permissions: Record<string, string>; jobs: Record<string, Job> }

const workflowText = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")
const workflow = Bun.YAML.parse(workflowText) as Workflow
const tokenJobs = Object.entries(workflow.jobs).filter(([, job]) => JSON.stringify(job).includes("secrets.NPM_TOKEN"))

test("only the publish job can write to the repository, and it runs no repository code", () => {
	expect(workflow.permissions).toEqual({ contents: "read" })

	// find every job that grants contents write
	const writingJobs = Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.contents === "write")
	expect(writingJobs.map(([name]) => name)).toEqual(["publish-executables"])

	// keep the checkout and every build or test command out of the publish job
	const publishSteps = workflow.jobs["publish-executables"]?.steps ?? []
	expect(publishSteps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false)
	expect(publishSteps.some((step) => /^\s*(bun|bunx|npm|npx|node|bash scripts)\b/m.test(step.run ?? ""))).toBe(false)
})

test("the executables build and publish before npm packing and staging, and only staging sees the npm token", () => {
	expect(workflow.jobs["build-executable"]?.permissions).toEqual({ contents: "read" })
	expect(workflow.jobs["publish-executables"]?.needs).toBe("build-executable")
	expect(workflow.jobs.pack?.needs).toBe("publish-executables")
	expect(workflow.jobs.stage?.needs).toBe("pack")

	// name each job that reads the npm token secret
	expect(tokenJobs.map(([name]) => name)).toEqual(["stage"])
})

test("a job that runs repository code holds no publishing credential", () => {
	const runsRepositoryCode = (job: Job): boolean =>
		job.steps.some((step) => step.uses?.startsWith("actions/checkout") || step.uses === "./.github/actions/setup-bun")

	// keep the token and the OIDC grant out of every job that checks out or builds the repository
	for (const [name, job] of Object.entries(workflow.jobs).filter(([, job]) => runsRepositoryCode(job))) {
		expect({ name, secret: JSON.stringify(job).includes("secrets.NPM_TOKEN") }).toEqual({ name, secret: false })
		expect({ name, oidc: job.permissions?.["id-token"] }).toEqual({ name, oidc: undefined })
	}
})

test("the job that holds the npm token checks out nothing and runs no repository script", () => {
	for (const [, job] of tokenJobs) {
		expect(job.steps.some((step) => step.uses?.startsWith("actions/checkout") || step.uses?.startsWith("./"))).toBe(
			false,
		)
		expect(job.steps.some((step) => /\b(bun|bunx|bash scripts)\b/.test(step.run ?? ""))).toBe(false)

		// let no package lifecycle script run beside the token
		const runCommands = job.steps.map((step) => (step.run ?? "").replaceAll(/\\\n\s*/g, " "))
		const npmCommands = runCommands.flatMap((run) => run.match(/npm (install|i|ci|stage publish)\b[^\n]*/g) ?? [])
		expect(npmCommands.length).toBeGreaterThan(0)
		expect(npmCommands.every((command) => command.includes("--ignore-scripts"))).toBe(true)
	}
})

test("the stage job checks the tarball's name, version and integrity before staging it", () => {
	const steps = workflow.jobs.stage?.steps ?? []
	const checkStepIndex = steps.findIndex((step) => /openssl dgst -sha512/.test(step.run ?? ""))
	const stageStepIndex = steps.findIndex((step) => /npm stage publish/.test(step.run ?? ""))

	// check that the step runs before staging, reads the tarball's package.json and holds no token
	expect(checkStepIndex).toBeGreaterThan(-1)
	expect(checkStepIndex).toBeLessThan(stageStepIndex)
	expect(steps[checkStepIndex]?.run).toContain("package/package.json")
	expect(JSON.stringify(steps[checkStepIndex])).not.toContain("NPM_TOKEN")
})

test("the release script rejects a publishing credential and a pack without executable digests before building", () => {
	const run = (env: Record<string, string>, ...args: string[]): { exitCode: number; stderr: string } => {
		const spawnResult = Bun.spawnSync(["bash", "scripts/release-packages.sh", ...args], {
			cwd: new URL("..", import.meta.url).pathname,
			env: { PATH: process.env.PATH ?? "", ...env },
		})
		return { exitCode: spawnResult.exitCode, stderr: spawnResult.stderr.toString() }
	}

	// stop at the credential checks
	expect(run({ NPM_TOKEN: "fixture" }).exitCode).not.toBe(0)
	expect(run({ NODE_AUTH_TOKEN: "fixture" }).exitCode).not.toBe(0)

	// stop a pack or a public check with no digests, and an empty digest folder
	for (const mode of ["--pack", "--verify-public"]) {
		expect(run({}, mode)).toEqual({
			exitCode: 1,
			stderr: "Set EXECUTABLE_FILES to the folder of executable .files.json digests.\n",
		})
	}
	const emptyDigestFolder = mkdtempSync(join(tmpdir(), "executable-files-"))
	expect(run({ EXECUTABLE_FILES: emptyDigestFolder }, "--pack")).toEqual({
		exitCode: 1,
		stderr: `${emptyDigestFolder} holds no executable digests.\n`,
	})
	rmSync(emptyDigestFolder, { recursive: true })
})
