import type { MongoLogId } from "@mongodb-js/mcp-types";

function mongoLogId(id: number): MongoLogId {
    return { __value: id };
}

/**
 * Log IDs for use across all MCP packages.
 * These are defined in @mongodb-js/mcp-core to avoid circular dependencies.
 */
export const LogId = {
    serverStartFailure: mongoLogId(1_000_001),
    serverInitialized: mongoLogId(1_000_002),
    serverCloseRequested: mongoLogId(1_000_003),
    serverClosed: mongoLogId(1_000_004),
    serverCloseFailure: mongoLogId(1_000_005),
    serverDuplicateLoggers: mongoLogId(1_000_006),
    serverMcpClientSet: mongoLogId(1_000_007),

    atlasCheckCredentials: mongoLogId(1_001_001),
    atlasDeleteDatabaseUserFailure: mongoLogId(1_001_002),
    atlasConnectFailure: mongoLogId(1_001_003),
    atlasInspectFailure: mongoLogId(1_001_004),
    atlasConnectAttempt: mongoLogId(1_001_005),
    atlasConnectSucceeded: mongoLogId(1_001_006),
    atlasApiRevokeFailure: mongoLogId(1_001_007),
    atlasIpAccessListAdded: mongoLogId(1_001_008),
    atlasIpAccessListAddFailure: mongoLogId(1_001_009),
    atlasApiBaseUrlInsecure: mongoLogId(1_001_010),
    atlasSharedTierAlertsHookWarning: mongoLogId(1_001_011),

    telemetryDisabled: mongoLogId(1_002_001),
    telemetryEmitFailure: mongoLogId(1_002_002),
    telemetryEmitStart: mongoLogId(1_002_003),
    telemetryEmitSuccess: mongoLogId(1_002_004),
    telemetryMetadataError: mongoLogId(1_002_005),
    deviceIdResolutionError: mongoLogId(1_002_006),
    deviceIdTimeout: mongoLogId(1_002_007),
    telemetryClose: mongoLogId(1_002_008),
    telemetryRateLimited: mongoLogId(1_002_009),

    toolExecute: mongoLogId(1_003_001),
    toolExecuteFailure: mongoLogId(1_003_002),
    toolDisabled: mongoLogId(1_003_003),
    toolMetadataChange: mongoLogId(1_003_004),
    toolConfirmationRequested: mongoLogId(1_003_005),
    toolConfirmationSettled: mongoLogId(1_003_006),
    toolConfirmationStandaloneStreamFallback: mongoLogId(1_003_007),

    mongodbConnectFailure: mongoLogId(1_004_001),
    mongodbDisconnectFailure: mongoLogId(1_004_002),
    mongodbConnectTry: mongoLogId(1_004_003),
    mongodbCursorCloseError: mongoLogId(1_004_004),
    mongodbIndexCheckFailure: mongoLogId(1_004_005),
    searchCapabilityProbe: mongoLogId(1_004_006),
    mongodbGetSearchIndexesFailure: mongoLogId(1_004_007),
    mongodbSearchIndexOnViewDiagnosisFailure: mongoLogId(1_004_008),
    mongodbListCollectionsFailure: mongoLogId(1_004_009),

    toolUpdateFailure: mongoLogId(1_005_001),
    resourceUpdateFailure: mongoLogId(1_005_002),
    updateToolMetadata: mongoLogId(1_005_003),
    toolValidationError: mongoLogId(1_005_004),

    streamableHttpTransportStarted: mongoLogId(1_006_001),
    sessionCloseFailure: mongoLogId(1_006_002),
    sessionCloseNotification: mongoLogId(1_006_003),
    sessionCloseNotificationFailure: mongoLogId(1_006_004),
    streamableHttpTransportRequestFailure: mongoLogId(1_006_005),
    streamableHttpTransportCloseFailure: mongoLogId(1_006_006),
    streamableHttpTransportKeepAliveFailure: mongoLogId(1_006_007),
    streamableHttpTransportKeepAlive: mongoLogId(1_006_008),
    streamableHttpTransportHttpHostWarning: mongoLogId(1_006_009),
    streamableHttpTransportSessionNotFound: mongoLogId(1_006_010),
    streamableHttpTransportDisallowedExternalSessionError: mongoLogId(1_006_011),
    streamableHttpTransportSessionLimitExceeded: mongoLogId(1_006_012),
    streamableHttpTransportClientStateSaveFailure: mongoLogId(1_006_013),
    streamableHttpTransportClientStateRestoreFailure: mongoLogId(1_006_014),
    streamableHttpTransportRequestCancelledOnDisconnect: mongoLogId(1_006_015),

    httpServerStarted: mongoLogId(1_006_100),
    httpServerStopping: mongoLogId(1_006_101),
    httpServerStopped: mongoLogId(1_006_102),
    httpServerRequestRejected: mongoLogId(1_006_103),
    httpServerHostValidationDisabled: mongoLogId(1_006_104),

    exportCleanupError: mongoLogId(1_007_001),
    exportCreationError: mongoLogId(1_007_002),
    exportCreationCleanupError: mongoLogId(1_007_003),
    exportReadError: mongoLogId(1_007_004),
    exportCloseError: mongoLogId(1_007_005),
    exportedDataListError: mongoLogId(1_007_006),
    exportedDataAutoCompleteError: mongoLogId(1_007_007),
    exportLockError: mongoLogId(1_007_008),

    oidcFlow: mongoLogId(1_008_001),

    atlasPaSuggestedIndexesFailure: mongoLogId(1_009_001),
    atlasPaDropIndexSuggestionsFailure: mongoLogId(1_009_002),
    atlasPaSchemaAdviceFailure: mongoLogId(1_009_003),
    atlasPaSlowQueryLogsFailure: mongoLogId(1_009_004),
    atlasPaQueryShapeInsightsFailure: mongoLogId(1_009_005),

    atlasLocalDockerNotRunning: mongoLogId(1_010_001),
    atlasLocalUnsupportedPlatform: mongoLogId(1_010_002),

    assistantListKnowledgeSourcesError: mongoLogId(1_011_001),
    assistantSearchKnowledgeError: mongoLogId(1_011_002),

    streamsProcessorStateLookupFailure: mongoLogId(1_012_001),

    monitoringServerMetricsFailure: mongoLogId(1_013_001),

    connectionRegistryRevoked: mongoLogId(1_014_001),
    connectionRegistryRevokeCallbackFailure: mongoLogId(1_014_002),
    connectionRegistryDialFailure: mongoLogId(1_014_003),
} as const;
