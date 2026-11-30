import { checkOperation } from "../boundOperation.ts"
import { InspectionError, type Operation } from "../contracts.ts"
import { builtInLimits } from "../limitSettings.ts"
import { buildGuestArguments } from "./buildGuestArguments.ts"
import { type Runtime, runRequiredCommand } from "./requestRuntime.ts"

// the largest project file a read returns or a write accepts: the bound on edit contents
const maxProjectFileBytes = builtInLimits.maxEditBytes

// Verify the opened descriptors so renaming a symlink cannot redirect a checked write.
const projectFile = [
	`import os, stat, sys
root, mode, path = sys.argv[1:]
def inside(fd):
    target = os.readlink("/proc/self/fd/" + str(fd))
    if os.path.commonpath([root, target]) != root:
        raise ValueError("File is outside project")`,

	// A new entry can only be created inside the directory we just verified.
	`parent, name = os.path.split(path)
directory = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
inside(directory)
flags = os.O_NONBLOCK | (os.O_RDONLY if mode == "read" else os.O_WRONLY)
try:
    fd = os.open(name, flags, dir_fd=directory)`,

	// Exclusive creation refuses a dangling link or a newly occupied name.
	`except FileNotFoundError:
    if mode == "read":
        raise
    fd = os.open(name, flags | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o666, dir_fd=directory)
inside(fd)
if not stat.S_ISREG(os.fstat(fd).st_mode):
    raise ValueError("Expected a regular file")`,

	// Truncate only the verified descriptor. The extra byte read passes the host's output bound, which reports truncation.
	`if mode == "read":
    with os.fdopen(fd, "rb") as source:
        sys.stdout.buffer.write(source.read(${maxProjectFileBytes + 1}))
else:
    with os.fdopen(fd, "wb") as destination:
        destination.truncate(0)
        destination.write(sys.stdin.buffer.read(${maxProjectFileBytes}))`,
].join("\n")

/**
 * Reads a bounded project file through the unprivileged guest boundary.
 */
export function readProjectFile({
	runtime,
	path,
	operation,
}: {
	runtime: Runtime
	path: string
	operation: Operation
}): Promise<string> {
	return runRequiredCommand(
		runtime,
		buildGuestArguments(
			{
				argv: ["/usr/bin/python3", "-I", "-c", projectFile, "/project", "read", validatedPath(path)],
				timeoutMs: operation.timeoutMs,
			},
			undefined,
		).argv,
		operation,
		{ isFullOutputRequired: true, maxBytes: maxProjectFileBytes },
	)
}

/**
 * Bounds file writes before passing contents on stdin to the guest.
 */
export async function writeProjectFile({
	runtime,
	path,
	contents,
	operation,
}: {
	runtime: Runtime
	path: string
	contents: string
	operation: Operation
}): Promise<void> {
	// validate the write target and bound its contents
	const target = validatedPath(path)
	if (Buffer.byteLength(contents) > maxProjectFileBytes) {
		throw new InspectionError("input-limit", "File exceeds input limit")
	}
	checkOperation(operation.signal)
	const result = await runtime.exec(
		buildGuestArguments(
			{
				argv: ["/usr/bin/python3", "-I", "-c", projectFile, "/project", "write", target],
				timeoutMs: operation.timeoutMs,
			},
			undefined,
		).argv,
		{ stdin: contents, timeoutSecs: Math.max(1, Math.ceil(operation.timeoutMs / 1000)) },
	)
	if (result.exitCode !== 0) {
		throw new InspectionError("write-failed", "Could not write project file")
	}
}

function validatedPath(path: string): string {
	// constrain file operations to relative paths beneath the guest project
	if (
		!path ||
		path.startsWith("/") ||
		path.split("/").some((part) => !part || part === "." || part === "..") ||
		path.includes("\0")
	) {
		throw new InspectionError("invalid-path", "Expected a relative project file")
	}

	// anchor the validated path inside the project mount
	return `/project/${path}`
}
