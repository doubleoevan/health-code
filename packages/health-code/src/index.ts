export type { PromptName, PromptOverrides, PromptReference } from "./readPrompt.ts"

import { readPackageFile } from "./readPackageFile.ts"

// Include the installed release in hosted inspection cache keys.
export const libraryVersion: string = JSON.parse(readPackageFile("package.json").toString("utf8")).version

export type {
	/**
	 * @deprecated Use InspectionEventV2.
	 */
	InspectionEventV2 as EnrichedInspectionEvent,
	/**
	 * @deprecated Use InspectionReportV2.
	 */
	InspectionReportV2 as EnrichedReportCard,
	/**
	 * @deprecated Use UpgradeReportV2.
	 */
	UpgradeReportV2 as EnrichedUpgradeReport,
} from "./agentContracts.ts"

/**
 * @deprecated Use InspectionOptionsV2 with repair and featureAdoption.
 */
export type EnrichedInspectionOptions =
	| import("./agentContracts.ts").PreviousInspectionOptions
	| import("./agentContracts.ts").InspectionOptionsV2
export type {
	CodeFeatureMatch,
	/**
	 * @deprecated Use CodeFeatureMatch.
	 */
	CodeFeatureMatch as FeatureMatch,
	InspectionEventV2,
	InspectionModels,
	InspectionOptionsV2,
	InspectionReportV2,
	/**
	 * @deprecated Use InspectionReportV2.
	 */
	InspectionReportV2 as ReportCardV2,
	ModelRoute,
	ModelUsage,
	Patch,
	Pricing,
	UpgradeReportV2,
	Verdict,
} from "./agentContracts.ts"
export { testInventorySummarySchema } from "./checks/testInventorySummary.ts"
export type {
	Baseline,
	CheckResult,
	Command,
	CommandResult,
	EcosystemAdapter,
	Evidence,
	InspectionEvent,
	InspectionLimits,
	InspectionOptions,
	InspectionReport,
	/**
	 * @deprecated Use InspectionReport.
	 */
	InspectionReport as ReportCard,
	InstallationFinding,
	Observation,
	Operation,
	PackageManager,
	Sandbox,
	SandboxProvider,
	TestFailure,
	Upgrade,
	UpgradeReport,
} from "./contracts.ts"
export { explainedErrorCodes, InspectionError, SandboxUnavailableError } from "./contracts.ts"
export { inspectRepository } from "./inspection/inspectRepository.ts"
export {
	getUpgrade,
	type ListUpgradesOptions,
	listUpgrades,
	type ResolvedUpgrade,
	type ResolveUpgradeOptions,
	readUpgradeMenuFeatures,
	readUpgradeMenuFeatures as readMenuFeatures,
	resolveUpgrade,
	toUpgradeMenuReport,
	type UpgradeMenu,
} from "./inspection/listUpgrades.ts"
export { toUsageCosts } from "./inspection/meterRuntimes.ts"
export type { UpgradeMenuLimits } from "./inspection/upgradeMenuContext.ts"
export { type LimitReached, toLimitReachedText } from "./limitReached.ts"
export { builtInLimits, type LimitName, type LimitSetting, limitSettings } from "./limitSettings.ts"
export { buildInvestigationPrompt } from "./models/buildPrompt.ts"
export type {
	ModelRequestSandbox,
	ModelRequestSandboxEvent,
	ModelRequestSandboxInspectionReport,
	/**
	 * @deprecated Use ModelRequestSandboxInspectionReport.
	 */
	ModelRequestSandboxInspectionReport as ModelRequestSandboxReportCard,
	ModelRequestSandboxOptions,
	RuntimeUsage,
	SandboxModelRequest,
	SandboxModelRoutes,
} from "./models/modelRequestSandbox.ts"
export { isModelRequestSandboxName, toModelRequestSandboxName } from "./models/modelRequestSandbox.ts"
export {
	createHostModel,
	modelSettingNames,
	readModelOrigin,
	readModelRoutes,
	toModelSecretName,
} from "./models/readModelRoutes.ts"
export {
	readInspectionLimits,
	readLimitSettings,
	readLimitValues,
	readModelLimits,
	readSandboxSize,
	toInspectionTimeInJob,
} from "./readLimitSettings.ts"
export type { PackageFile } from "./readPackageFile.ts"
export { type PackageFileDigest, readPackageFileDigests } from "./readPackageFileDigests.ts"
export {
	createFakeSandboxProvider,
	type FixtureCommand,
	type SandboxFixture,
} from "./sandbox/createFakeSandboxProvider.ts"
export { createSandboxProvider, type ProviderOptions } from "./sandbox/createSandboxProvider.ts"
export { isExactVersion, packageManagerDisplayNames } from "./sandbox/packageManagerVersions.ts"
export { reconcileSandboxes } from "./sandbox/reconcileSandboxes.ts"
export { type InspectionMode, toInspectionMode } from "./toInspectionMode.ts"
export { toDurationText } from "./toLimitText.ts"
export { toRepositoryUrl } from "./toRepositoryUrl.ts"
// export the fake GitHub, the release age notice and the upgrade menu types
export {
	createFakeGithub,
	type FakeGithub,
	type FakePullRequest,
	type FakeRepository,
} from "./upgrades/createFakeGithub.ts"
export { isPackageName } from "./upgrades/fetchRegistryVersions.ts"
export { readBoundedBytes } from "./upgrades/readBoundedJson.ts"
export { type MinimumReleaseAge, toReleaseAgeNotice } from "./upgrades/readCommittedReleaseAge.ts"
export {
	isAccountLogin,
	isMajorUpgrade,
	type MovedDependency,
	type PullRequestTarget,
	type PullRequestTargetOptions,
	type PullRequestTargetReason,
	patchBranchPrefix,
	pullRequestTargetMessages,
	pullRequestTargetReasons,
	readPullRequestTarget,
} from "./upgrades/readPullRequestTarget.ts"
export type { UnreadableRepository } from "./upgrades/readRepositoryFiles.ts"
export { isGitObjectId } from "./upgrades/readRepositoryFiles.ts"

// export the release feature reader and the upgrade menu grouping
export {
	type ReleaseFeaturePage,
	readUpgradeFeatures,
	toFeaturePage,
	type UpgradeFeatures,
} from "./upgrades/readUpgradeFeatures.ts"
export { readGithubRateLimit, toGithubHeaders } from "./upgrades/requestGithubApi.ts"
export { RequestTimeoutError, requestWithHeaderTimeout } from "./upgrades/requestWithHeaderTimeout.ts"
export {
	type DependencyChoice,
	dependenciesPerPage,
	toUpgradeMenu,
	toUpgradeTargetKey,
	type UpgradeMenuOrder,
	type UpgradeMenuOrder as MenuOrder,
	type UpgradeMenuTarget,
	type UpgradeMenuTarget as MenuTarget,
} from "./upgrades/toUpgradeMenu.ts"
export { toUtcTime } from "./upgrades/toUtcTime.ts"
