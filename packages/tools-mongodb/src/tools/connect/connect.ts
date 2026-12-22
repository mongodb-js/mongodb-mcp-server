import { z } from "zod";
import { MongoDBToolBase } from "../../mongodbTool.js";
import type { ToolArgs, ToolOutput, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, CallToolResult, ConnectionMetadata, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { PRECONFIGURED_CONNECTION_ID } from "../../common/connectionRegistry.js";

const ConnectOutputSchema = {
    connectionId: z.string(),
};

const ConnectArgsShape = {
    connectionString: z.string().describe("MongoDB connection string (in the mongodb:// or mongodb+srv:// format)"),
    connectionName: z
        .string()
        .refine((value) => value !== PRECONFIGURED_CONNECTION_ID, {
            message: `"${PRECONFIGURED_CONNECTION_ID}" is a reserved connection name`,
        })
        .optional()
        .describe(
            'Optional short label for the connection (stored slugified with a short suffix, e.g. "staging" becomes staging-<suffix>). Shown in connection listings; helpful for telling multiple connections apart.'
        ),
};

/** Points clients at the connections the server configuration already declares, listing their ids. */
function configuredConnectionsNote(connectionIds: readonly string[]): string {
    if (connectionIds.length === 0) {
        return "";
    }
    if (connectionIds.length === 1 && connectionIds[0] === PRECONFIGURED_CONNECTION_ID) {
        return ' A connection with the id "preconfigured" already exists for the connection string the server was configured with — there is no need to call this tool to use it.';
    }
    const ids = connectionIds.map((id) => `"${id}"`).join(", ");
    return ` Connections for the connection strings the server was configured with already exist, with these connectionIds: ${ids} — there is no need to call this tool to use them.`;
}

export class ConnectTool extends MongoDBToolBase {
    static toolName = "connect";
    public title = "Connect to MongoDB";
    public override description = `Connect to a MongoDB instance and get back a connectionId to pass to the other MongoDB tools. Each call establishes a new, independent connection — multiple connections can be active at the same time.${configuredConnectionsNote(
        Object.keys(this.server.config.connectionStrings)
    )}`;

    public override argsShape(): typeof ConnectArgsShape {
        return ConnectArgsShape;
    }

    static operationType: OperationType = "connect";

    public override outputSchema(): typeof ConnectOutputSchema {
        return ConnectOutputSchema;
    }

    protected override async execute(
        { connectionString, connectionName }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const entry = await this.server.connectionRegistry.connect({
            settings: { connectionString },
            name: connectionName,
            clientName: request.clientInfo?.name,
        });

        return {
            content: [
                {
                    type: "text",
                    text: `Successfully connected to MongoDB. Your connectionId is "${entry.connectionId}" — pass it as the connectionId argument to all MongoDB tool calls that should run against this connection.`,
                },
            ],
            structuredContent: { connectionId: entry.connectionId },
        };
    }

    protected override async resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { result }: { result: CallToolResult }
    ): Promise<ConnectionMetadata> {
        const connectionId = (result.structuredContent as ToolOutput<ReturnType<typeof this.outputSchema>> | undefined)
            ?.connectionId;
        return {
            ...(connectionId && { connection_id: connectionId }),
            ...this.getConnectionInfoMetadata(await this.peekConnection(connectionId)),
        };
    }
}
