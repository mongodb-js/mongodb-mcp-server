/** This file is temporarily used for generating API reports against the v1 API for comparison purposes. */
export { CliServer, type CliServerOptions } from "@mongodb-js/mcp-cli";
export { type UserConfig, UserConfigSchema, configRegistry } from "@mongodb-js/mcp-cli";
export { parseUserConfig, defaultParserOptions, type ParserOptions } from "@mongodb-js/mcp-cli";

export { createAtlasLocalClient } from "@mongodb-js/mcp-tools-atlas-local";
export { AllTools } from "./allTools.js";
export { packageInfo } from "./common/packageInfo.js";
export { ExportedData } from "@mongodb-js/mcp-cli";

export { LoggerBase, CompositeLogger, NoopLogger } from "@mongodb-js/mcp-core";
export { type LogLevel, type LogPayload, type LoggerType } from "@mongodb-js/mcp-types";
export { type EventMap, type DefaultEventMap } from "@mongodb-js/mcp-types";
export { McpLogger } from "@mongodb-js/mcp-logging";
export { ConsoleLogger } from "@mongodb-js/mcp-logging";
export { StdioRunner } from "@mongodb-js/mcp-core";

// HTTP-specific transports
export {
    StreamableHttpRunner,
    MCPHttpServer,
    MonitoringServer,
    type StreamableHttpRunnerOptions,
    type MCPHttpServerOptions,
    type MonitoringServerOptions,
} from "@mongodb-js/mcp-http-runners";
export type { NodeStreamableHTTPServerTransport as StreamableHTTPServerTransport } from "@modelcontextprotocol/node";

// Web-friendly transports (from core)
export { type ITransportRunner, type TransportRequestContext } from "@mongodb-js/mcp-types";
export {
    ConnectionManager,
    MCPConnectionManager,
    type ConnectionStateConnected,
    type AnyConnectionState,
    type ConnectionState,
    type ConnectionStateConnecting,
    type ConnectionStateDisconnected,
    type ConnectionStateErrored,
    type ConnectionSettings,
    type ConnectionManagerEvents,
    type ConnectionTag,
    type OIDCConnectionAuthType,
} from "@mongodb-js/mcp-tools-mongodb";
export {
    connectionErrorHandler,
    type ConnectionErrorHandler,
    type ConnectionErrorHandled,
    type ConnectionErrorUnhandled,
    type ConnectionErrorHandlerContext,
} from "@mongodb-js/mcp-tools-mongodb";
export {
    ErrorCodes,
    MongoDBError,
    QUERY_COUNT_MAX_TIME_MS_CAP,
    AGG_COUNT_MAX_TIME_MS_CAP,
} from "@mongodb-js/mcp-tools-mongodb";
export { AtlasTelemetry, EventCache } from "@mongodb-js/mcp-atlas-telemetry";
export type {
    TelemetryEvent,
    TelemetryEventInput,
    TelemetryCommonProperties,
    TelemetryBaseEvent,
    TelemetryBaseEventInput,
    TelemetryEvents,
    TelemetryConfig,
} from "@mongodb-js/mcp-atlas-telemetry";
export { Keychain } from "@mongodb-js/mcp-core";
export { UserFacingError, ToolArgumentValidationError, ConfirmationDeclinedError } from "@mongodb-js/mcp-core";
export type { Secret } from "@mongodb-js/mcp-types";
export { Elicitation } from "@mongodb-js/mcp-core";
export { applyConfigOverrides, ConfigOverrideError, getConfigMeta, nameToConfigKey } from "@mongodb-js/mcp-cli";
export { onlyStricterLogLevelOverride } from "@mongodb-js/mcp-cli";
export { ExportsManager, type ExportsRegistry } from "@mongodb-js/mcp-tools-mongodb";
export { DeviceId } from "@mongodb-js/mcp-tools-mongodb";
export type { MonitoringServerFeature } from "@mongodb-js/mcp-tools-mongodb";
export { ApiClient, type ApiClientOptions } from "@mongodb-js/mcp-atlas-api-client";
export type { AuthProvider } from "@mongodb-js/mcp-atlas-api-client";
export { ClientCredentialsAuthProvider } from "@mongodb-js/mcp-atlas-api-client";
export { UIRegistry } from "@mongodb-js/mcp-ui/registry";
export { ToolBase, type AnyToolClass, type AnyToolBase, type ToolClass, type ToolArgs } from "@mongodb-js/mcp-core";
export { type ToolExecutionContext, type ToolRequest } from "@mongodb-js/mcp-types";
export { type OperationType } from "@mongodb-js/mcp-types";
export { type ToolCategory } from "@mongodb-js/mcp-types";
export { TRANSPORT_PAYLOAD_LIMITS, type TransportType } from "@mongodb-js/mcp-cli";
export {
    PrometheusMetrics,
    createDefaultMetrics,
    type DefaultPrometheusMetricDefinitions,
    type InstanceLabels,
    type PrometheusMetricsOptions,
    Registry,
    Gauge,
    Histogram,
    Counter,
} from "@mongodb-js/mcp-metrics";
export {
    JSON_RPC_ERROR_CODE_PROCESSING_REQUEST_FAILED,
    JSON_RPC_ERROR_CODE_INVALID_REQUEST,
} from "@mongodb-js/mcp-core";
