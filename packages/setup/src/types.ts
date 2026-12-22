/**
 * Config interface used by the setup wizard.
 */
export interface SetupConfig {
    apiBaseUrl: string;
    telemetry: "enabled" | "disabled";
    /** Value of the `source` field on telemetry events. Defaults to `"mdbmcp"` when unset. */
    telemetrySource?: string;
    connectionString?: string;
    transport: "stdio" | "http";
    httpHost: string;
}
