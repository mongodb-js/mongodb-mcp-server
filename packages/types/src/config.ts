import type { PreviewFeature } from "./schemas.js";

export type TransportType = "stdio" | "http";

export interface IToolConfig {
    transport: TransportType;
    httpBodyLimit?: number;
    httpResponseType: "sse" | "json";
    readOnly: boolean;
    disabledTools: string[];
    confirmationRequiredTools: string[];
    previewFeatures: PreviewFeature[];
    disableUntrustedDataWarning?: boolean;
    /** Value of the `source` field on telemetry events. Defaults to `"mdbmcp"` when unset. */
    telemetrySource?: string;
}

/** Server metadata for the server. */
export type ServerMetadata = {
    version: string;
    mcpServerName: string;
    engines?: { node: string };
};
