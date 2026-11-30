import { expect, test } from "bun:test"
import { toReleaseLabel } from "./UpgradeMenu.tsx"

test("a release link names a scoped tag as written", () => {
	// decode the tag GitHub's release address encodes
	expect(toReleaseLabel("https://github.com/TanStack/query/releases/tag/%40tanstack%2Freact-query%405.108.4")).toBe(
		"@tanstack/react-query@5.108.4",
	)
	expect(toReleaseLabel("https://github.com/simple-icons/simple-icons/releases/tag/16.38.1")).toBe("16.38.1")

	// keep a malformed segment as it is
	expect(toReleaseLabel("https://example.com/notes/100%")).toBe("100%")
})
