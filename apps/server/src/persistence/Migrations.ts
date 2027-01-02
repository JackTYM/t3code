import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  [61, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [62, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [63, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [
    64,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [65, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  [
    66,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  [67, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  [68, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [69, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [70, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [71, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [72, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [73, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    74,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [75, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    76,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [
    77,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
  ],
  [
    78,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [79, "DelegatedRecoveryIndexes", () => import("./Migrations/079_DelegatedRecoveryIndexes.ts")],
  [80, "ScheduledTaskThreadMode", () => import("./Migrations/080_ScheduledTaskThreadMode.ts")],
  [
    81,
    "ProjectionMessageSearchText",
    () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
  ],
  [82, "TurnItemConversationIndex", () => import("./Migrations/082_TurnItemConversationIndex.ts")],
  [83, "CommandReadIndexes", () => import("./Migrations/083_CommandReadIndexes.ts")],
  [84, "LastExecutedRunIndex", () => import("./Migrations/084_LastExecutedRunIndex.ts")],
  [85, "TurnItemCounts", () => import("./Migrations/085_TurnItemCounts.ts")],
  [86, "QueuedTurnInputIndex", () => import("./Migrations/086_QueuedTurnInputIndex.ts")],
  [
    87,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
  ],
  [88, "TurnItemTypeStatusIndex", () => import("./Migrations/088_TurnItemTypeStatusIndex.ts")],
  [89, "ShellThreadReadIndexes", () => import("./Migrations/089_ShellThreadReadIndexes.ts")],
  [90, "AuthConnectDevices", () => import("./Migrations/090_AuthConnectDevices.ts")],
  [91, "AuthConnectDeniedRequests", () => import("./Migrations/091_AuthConnectDeniedRequests.ts")],
  [
    92,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [93, "ProviderTurnAttemptIndex", () => import("./Migrations/093_ProviderTurnAttemptIndex.ts")],
  [
    94,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
  ],
  [95, "TurnItemInlineWorkOutput", () => import("./Migrations/095_TurnItemInlineWorkOutput.ts")],
  [
    96,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
  ],
  [97, "IssueTrackerBindings", () => import("./Migrations/097_IssueTrackerBindings.ts")],
  [98, "ActiveShellIndexIndexes", () => import("./Migrations/098_ActiveShellIndexIndexes.ts")],
  [99, "BackgroundRecoveryIndexes", () => import("./Migrations/099_BackgroundRecoveryIndexes.ts")],
  [100, "TurnStartReadIndexes", () => import("./Migrations/100_TurnStartReadIndexes.ts")],
  [101, "DelegatedTaskReadIndexes", () => import("./Migrations/101_DelegatedTaskReadIndexes.ts")],
  [102, "ThreadItemCounts", () => import("./Migrations/102_ThreadItemCounts.ts")],
  [
    103,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    104,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
  ],
  [105, "TaskFolders", () => import("./Migrations/105_TaskFolders.ts")],
  [106, "WorktreePathKeyIndex", () => import("./Migrations/106_WorktreePathKeyIndex.ts")],
  [107, "DeferredSlashCommandIndex", () => import("./Migrations/107_DeferredSlashCommandIndex.ts")],
  [108, "AgentFeedback", () => import("./Migrations/108_AgentFeedback.ts")],
  [109, "IssueTrackerAccounts", () => import("./Migrations/109_IssueTrackerAccounts.ts")],
  [110, "Workflows", () => import("./Migrations/110_Workflows.ts")],
  [111, "SupersededRunAttemptIndex", () => import("./Migrations/111_SupersededRunAttemptIndex.ts")],
  [112, "LayoutCommandApprovals", () => import("./Migrations/112_LayoutCommandApprovals.ts")],
  [113, "WorkflowSkippedRuns", () => import("./Migrations/113_WorkflowSkippedRuns.ts")],
  [114, "WorkflowRunIndexes", () => import("./Migrations/114_WorkflowRunIndexes.ts")],
  [115, "WorkflowRunTags", () => import("./Migrations/115_WorkflowRunTags.ts")],
  [116, "ForkHistoryMembership", () => import("./Migrations/116_ForkHistoryMembership.ts")],
  [117, "WorkflowMailSender", () => import("./Migrations/117_WorkflowMailSender.ts")],
  [118, "WorkflowPools", () => import("./Migrations/118_WorkflowPools.ts")],
  [119, "BotMail", () => import("./Migrations/119_BotMail.ts")],
  [120, "BotMailBulk", () => import("./Migrations/120_BotMailBulk.ts")],
  [121, "WorkflowRunSubject", () => import("./Migrations/121_WorkflowRunSubject.ts")],
  [
    122,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/122_PeerLinkReachabilityErrors.ts"),
  ],
  [123, "AgentFeedbackErrorCode", () => import("./Migrations/123_AgentFeedbackErrorCode.ts")],
  [124, "WorkflowOpenedRunReceipts", () => import("./Migrations/124_WorkflowOpenedRunReceipts.ts")],
  [125, "WorkflowRunTagIndex", () => import("./Migrations/125_WorkflowRunTagIndex.ts")],
  [126, "PullRequestThreadIndex", () => import("./Migrations/126_PullRequestThreadIndex.ts")],
  [
    127,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/127_WorkflowRunReferenceLookup.ts"),
  ],
  [
    128,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/128_ScheduledTaskPendingOutcome.ts"),
  ],
  [129, "ScheduledRunPromptIndex", () => import("./Migrations/129_ScheduledRunPromptIndex.ts")],
  [
    130,
    "RunRestartContinuationIndex",
    () => import("./Migrations/130_RunRestartContinuationIndex.ts"),
  ],
  [131, "PendingSettleScripts", () => import("./Migrations/131_PendingSettleScripts.ts")],
  [132, "CleanMessageSearchIndex", () => import("./Migrations/132_CleanMessageSearchIndex.ts")],
  [133, "WorkflowRunResultPreviews", () => import("./Migrations/133_WorkflowRunResultPreviews.ts")],
  [
    134,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/134_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    135,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/135_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    136,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/136_RefreshLinkLabelSearchText.ts"),
  ],
  [137, "ScheduledTaskGateScript", () => import("./Migrations/137_ScheduledTaskGateScript.ts")],
  [
    138,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/138_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [139, "EffectClaimIndex", () => import("./Migrations/139_EffectClaimIndex.ts")],
  [
    140,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/140_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    141,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/141_TurnItemFoldPlanningIndexes.ts"),
  ],
  [142, "LimitRecoveryWakeIndex", () => import("./Migrations/142_LimitRecoveryWakeIndex.ts")],
  [143, "PendingHandoffIndex", () => import("./Migrations/143_PendingHandoffIndex.ts")],
  [144, "ThreadWorktreeLookupIndex", () => import("./Migrations/144_ThreadWorktreeLookupIndex.ts")],
  [145, "IssueThreadIndex", () => import("./Migrations/145_IssueThreadIndex.ts")],
  [146, "ScheduledTaskSendMode", () => import("./Migrations/146_ScheduledTaskSendMode.ts")],
  [
    147,
    "SubagentResultTransferIndex",
    () => import("./Migrations/147_SubagentResultTransferIndex.ts"),
  ],
  [148, "EffectOutboxPruneIndex", () => import("./Migrations/148_EffectOutboxPruneIndex.ts")],
  [149, "WorkflowStepThreadIndex", () => import("./Migrations/149_WorkflowStepThreadIndex.ts")],
  [150, "HomeWidgets", () => import("./Migrations/150_HomeWidgets.ts")],
  [
    151,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/151_HomeWidgetInlineWorkOutput.ts"),
  ],
  [152, "ActiveThreadGroupIndex", () => import("./Migrations/152_ActiveThreadGroupIndex.ts")],
  [153, "WebhookTaskDueIndex", () => import("./Migrations/153_WebhookTaskDueIndex.ts")],
  [154, "GuestShareLookupIndex", () => import("./Migrations/154_GuestShareLookupIndex.ts")],
  [155, "RunUpdatedEventIndex", () => import("./Migrations/155_RunUpdatedEventIndex.ts")],
  [
    156,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/156_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [157, "WorkflowExpiryIndexes", () => import("./Migrations/157_WorkflowExpiryIndexes.ts")],
  [158, "WorkflowRunningStepIndex", () => import("./Migrations/158_WorkflowRunningStepIndex.ts")],
  [159, "FreshContextRunIndex", () => import("./Migrations/159_FreshContextRunIndex.ts")],
  [
    160,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/160_WorkflowRunsParentWaitIndex.ts"),
  ],
  [161, "LiveRunForkIndex", () => import("./Migrations/161_LiveRunForkIndex.ts")],
  [
    162,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/162_ProjectSettledThreadsIndex.ts"),
  ],
  [
    163,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/163_TimelineHistoryReadIndexes.ts"),
  ],
  [
    164,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/164_LegacyCommandReceiptsIndex.ts"),
  ],
  [165, "ThreadMessageCjkSearch", () => import("./Migrations/165_ThreadMessageCjkSearch.ts")],
  [
    166,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/166_ProviderThreadNativeIdIndex.ts"),
  ],
  [167, "ProviderTurnUsageIndex", () => import("./Migrations/167_ProviderTurnUsageIndex.ts")],
  [
    168,
    "PendingMergeBackTransferIndex",
    () => import("./Migrations/168_PendingMergeBackTransferIndex.ts"),
  ],
  [169, "RemoteDelegatedTaskIndex", () => import("./Migrations/169_RemoteDelegatedTaskIndex.ts")],
  [170, "TurnPlanningIndexes", () => import("./Migrations/170_TurnPlanningIndexes.ts")],
  [171, "LiveWindowReadIndexes", () => import("./Migrations/171_LiveWindowReadIndexes.ts")],
  [172, "TaskFolderBaseBranch", () => import("./Migrations/172_TaskFolderBaseBranch.ts")],
  [
    173,
    "DeletedThreadWorktreeIndex",
    () => import("./Migrations/173_DeletedThreadWorktreeIndex.ts"),
  ],
  [
    174,
    "PullRequestWatchCandidateIndex",
    () => import("./Migrations/174_PullRequestWatchCandidateIndex.ts"),
  ],
  [175, "RemoteResultIndex", () => import("./Migrations/175_RemoteResultIndex.ts")],
  [176, "DeletedThreadIndex", () => import("./Migrations/176_DeletedThreadIndex.ts")],
  [177, "RunProviderInstanceIndex", () => import("./Migrations/177_RunProviderInstanceIndex.ts")],
  [178, "WorkflowStepThreadIndexes", () => import("./Migrations/178_WorkflowStepThreadIndexes.ts")],
  [
    179,
    "ProviderAutoUpdateReleases",
    () => import("./Migrations/179_ProviderAutoUpdateReleases.ts"),
  ],
  [180, "ScheduledTaskCreatedFrom", () => import("./Migrations/180_ScheduledTaskCreatedFrom.ts")],
  [181, "ContextHandoffWindowIndex", () => import("./Migrations/181_ContextHandoffWindowIndex.ts")],
  [
    182,
    "ScopedMessageSearchThreadTriggers",
    () => import("./Migrations/182_ScopedMessageSearchThreadTriggers.ts"),
  ],
  [183, "RefreshEscapeSearchText", () => import("./Migrations/183_RefreshEscapeSearchText.ts")],
  [184, "WorkflowStepMessage", () => import("./Migrations/184_WorkflowStepMessage.ts")],
  [
    185,
    "DeletedThreadCleanupClaims",
    () => import("./Migrations/185_DeletedThreadCleanupClaims.ts"),
  ],
  [
    186,
    "LatestAuthoredMessageIndex",
    () => import("./Migrations/186_LatestAuthoredMessageIndex.ts"),
  ],
  [187, "FewerEventIndexWrites", () => import("./Migrations/187_FewerEventIndexWrites.ts")],
  [188, "ResumingMessageIndex", () => import("./Migrations/188_ResumingMessageIndex.ts")],
  [
    189,
    "RunningNativeSubagentIndex",
    () => import("./Migrations/189_RunningNativeSubagentIndex.ts"),
  ],
  [
    190,
    "RefreshMultilineInlineCodeSearchText",
    () => import("./Migrations/190_RefreshMultilineInlineCodeSearchText.ts"),
  ],
  [
    191,
    "SharedSessionSubagentIndexes",
    () => import("./Migrations/191_SharedSessionSubagentIndexes.ts"),
  ],
  [192, "LaunchNotices", () => import("./Migrations/192_LaunchNotices.ts")],
  [193, "SubagentThreadIndex", () => import("./Migrations/193_SubagentThreadIndex.ts")],
  [194, "RunInstanceExecutionOrder", () => import("./Migrations/194_RunInstanceExecutionOrder.ts")],
  [195, "FewerTurnItemIndexes", () => import("./Migrations/195_FewerTurnItemIndexes.ts")],
  [196, "ProgressWrites", () => import("./Migrations/196_ProgressWrites.ts")],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 81, 82, 85, 86, 88, 92, 94, 95, 99, 132, 135, 136, 141, 151, 155,
  163, 165, 167, 170, 183, 186, 187, 188, 190,
]);

// The newest migration that can outlast the fixed 30-minute deadline of older service launchers on
// a large database. Under one, a remote update refuses a large database with it pending. Move this
// to a newer migration that rebuilds indexes over every turn item, event, or message.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 141;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

/**
 * Callers check the tag of Effect's error, so this extends it. The message says which build to
 * start, so the CLI prints it without a stack trace.
 */
class UnsupportedMigrationHistoryError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new UnsupportedMigrationHistoryError({
      kind: "BadState",
      message: result.reason,
    });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

/**
 * A fork can record its own migration under id 53, so the migrator skips this
 * build's PullRequestFilesViewed and the table never exists. That migration is
 * idempotent, so run it directly and leave the fork's ledger row untouched.
 */
const repairForkedPullRequestFilesViewed = Effect.fn("repairForkedPullRequestFilesViewed")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
    `;
    if (tables.length === 0) return;
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name FROM effect_sql_migrations WHERE migration_id = 53
    `;
    if (rows.length === 0 || rows[0]!.name === "PullRequestFilesViewed") return;
    const pullRequestFilesViewed = yield* Effect.promise(
      () => import("./Migrations/053_PullRequestFilesViewed.ts"),
    );
    yield* pullRequestFilesViewed.default;
  },
);

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  if (toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID) {
    yield* repairForkedPullRequestFilesViewed();
  }
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 &&
      pending.some(([id]) => id === 141 || id === 151 || id === 155 || id === 187)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
