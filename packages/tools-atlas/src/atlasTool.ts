import { z } from "zod";
import type {
    CallToolResult,
    AtlasMetadata,
    ToolCategory,
    ToolServices,
    IToolConfig,
    ToolServer,
} from "@mongodb-js/mcp-types";
import { ToolBase } from "@mongodb-js/mcp-core";
import type { ToolArgs } from "@mongodb-js/mcp-core";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { LogId } from "@mongodb-js/mcp-core";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import type { ConnectionRegistry } from "@mongodb-js/mcp-tools-mongodb";

export interface IAtlasConfig extends IToolConfig {
    apiClientId?: string;
    apiClientSecret?: string;
    atlasTemporaryDatabaseUserLifetimeMs?: number;
    atlasClusterLogMaxScanBytes?: number;
}

/**
 * The services Atlas tools read from their server. Injected individually on
 * the server — there is no server-scoped session object.
 */
export type AtlasToolServices = ToolServices<IAtlasConfig> & {
    readonly apiClient: ApiClient;
    readonly connectionRegistry: ConnectionRegistry;
};

export type AtlasToolServer = ToolServer<AtlasToolServices>;

export abstract class AtlasToolBase extends ToolBase<AtlasToolServer> {
    static category: ToolCategory = "atlas";

    protected verifyAllowed(): boolean {
        if (!this.server.config.apiClientId || !this.server.config.apiClientSecret) {
            return false;
        }
        return super.verifyAllowed();
    }

    protected handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> | CallToolResult {
        if (error instanceof ApiClientError) {
            const statusCode = error.response.status;

            if (statusCode === 401) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Unable to authenticate with MongoDB Atlas, API error: ${error.message}

Hint: Your API credentials may be invalid, expired or lack permissions.
Please check your Atlas API credentials and ensure they have the appropriate permissions.
For more information on setting up API keys, visit: https://www.mongodb.com/docs/atlas/configure-api-access/`,
                        },
                    ],
                    isError: true,
                };
            }

            if (statusCode === 402) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Received a Payment Required API Error: ${error.message}

Payment setup is required to perform this action in MongoDB Atlas.
Please ensure that your payment method for your organization has been set up and is active.
For more information on setting up payment, visit: https://www.mongodb.com/docs/atlas/billing/`,
                        },
                    ],
                    isError: true,
                };
            }

            if (statusCode === 403) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `Received a Forbidden API Error: ${error.message}

You don't have sufficient permissions to perform this action in MongoDB Atlas.
Please ensure your API key has the necessary roles assigned.
For more information on Atlas API access roles, visit: https://www.mongodb.com/docs/atlas/api/service-accounts-overview/`,
                        },
                    ],
                    isError: true,
                };
            }
        }

        // For other types of errors, use the default error handling from the base class
        return super.handleError(error, args);
    }

    /**
     *
     * Resolves the tool metadata from the arguments passed to the tool
     *
     * @param args - The arguments passed to the tool
     * @returns The tool metadata
     */
    protected resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        { result }: { result: CallToolResult }
    ): AtlasMetadata | Promise<AtlasMetadata> {
        const toolMetadata: AtlasMetadata = {};

        // Create a typed parser for the exact shape we expect
        const argsShape = z.object(this.argsShape());
        const parsedResult = argsShape.safeParse(args);

        if (!parsedResult.success) {
            this.server.logger.debug({
                id: LogId.telemetryMetadataError,
                context: "tool",
                message: `Error parsing tool arguments: ${parsedResult.error.message}`,
            });
            return toolMetadata;
        }

        const data = parsedResult.data;

        // Extract projectId using type guard
        if ("projectId" in data && typeof data.projectId === "string" && data.projectId.trim() !== "") {
            toolMetadata.project_id = data.projectId;
        }

        // Extract orgId using type guard
        if ("orgId" in data && typeof data.orgId === "string" && data.orgId.trim() !== "") {
            toolMetadata.org_id = data.orgId;
        }
        return toolMetadata;
    }
}
