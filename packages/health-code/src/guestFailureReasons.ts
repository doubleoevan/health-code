import { limitSettings } from "./limitSettings.ts"

// the limit on one workspace's test report, named in its reason
const workspaceReportSize = limitSettings.workspaceReportSize

/**
 * Names the fixed reasons the Guest's project commands throw, which hold no repository text.
 */
export const guestFailureReasons = {
	projectCommandFailed: "Project command failed",
	missingCommand: "Missing command",
	unknownProjectCommand: "Unknown project command",
	invalidPackageName: "Invalid package name",
	invalidTargetVersion: "Invalid target version",

	// the bounded reads of the checkout and its patch verification inputs
	environmentScanLimit: "Environment scan exceeds limits",
	projectFileLimit: "Project file exceeds limits",
	projectFileCountLimit: "Project file count exceeds limits",
	invalidPageOffset: "Invalid patch verification page offset",
	pageSizeLimit: "File or hook entry exceeds the page size limit",
	lifecycleInventoryUnavailable: "Lifecycle inventory unavailable for Yarn Plug'n'Play",

	// the test capture and the reports it reads
	invalidTestCapture: "Invalid test capture",
	testProcessUnfinished: "Test process did not finish",
	unusableWorkspaceReport: "A workspace test runner wrote no usable report",
	workspaceReportSizeLimit: `A workspace test report exceeds its size limit. Raise ${workspaceReportSize.setting} or ${workspaceReportSize.option} to give it more.`,
	unsupportedReportDeclaration: "Unsupported report declaration",
	unexpectedReportDeclaration: "Unexpected report declaration",
	invalidTestReport: "Invalid test report",
	missingTestSuites: "Missing test suites",
	unnamedTestCase: "Unnamed test case",
	incompleteBunInventory: "Incomplete Bun test inventory",
	unattributedLoadingError: "Unattributed file loading error",
	unusableTestFileIdentity: "Unusable test file identity",
	incompleteJsonInventory: "Incomplete JSON test inventory",
	missingTestIdentities: "Missing test identities",
	jsonTotalsDisagree: "JSON test totals disagree",
	unknownJsonResult: "Unknown JSON test result",

	// the fixed reasons of the library modules the Guest bundles
	unsupportedReleaseAge: "Unsupported minimum release age",
	emptyMetadataResponse: "Empty metadata response",
	metadataSizeLimit: "Metadata exceeds the size limit",
	missingTestIdentity: "Missing test identity",
} as const
