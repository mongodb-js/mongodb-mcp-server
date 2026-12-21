import { connectionScopedArgsShape, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { ToolExecutionContext, OperationType } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { z } from "zod";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";

const LogsOutputSchema = {
    logs: z.array(z.string()),
    totalLinesWritten: z.number(),
    shownCount: z.number(),
};

export type LogsOutput = z.infer<z.ZodObject<typeof LogsOutputSchema>>;

const LogsArgsShapeVariants = connectionScopedArgsShape({
    type: z
        .enum(["global", "startupWarnings"])
        .optional()
        .default("global")
        .describe(
            "The type of logs to return. Global returns all recent log entries, while startupWarnings returns only warnings and errors from when the process started."
        ),
    limit: z
        .number()
        .int()
        .max(1024)
        .min(1)
        .optional()
        .default(50)
        .describe("The maximum number of log entries to return."),
});

export class LogsTool extends MongoDBToolBase {
    static toolName = "mongodb-logs";
    public title = "Get MongoDB Logs";
    public description =
        "Returns the most recent in-memory log entries (up to ~1024) of the mongod this connection is talking to, using getLog. Has no history or filtering. For dedicated Atlas clusters, use atlas-get-cluster-logs to search older logs, filter by severity/component/text, or read a specific node.";
    public argsShape(): typeof LogsArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(LogsArgsShapeVariants);
    }
    public override outputSchema(): typeof LogsOutputSchema {
        return LogsOutputSchema;
    }

    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId, type, limit }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const operationOptions = await this.getOperationOptions(request, connectionId);

        const result = await provider.runCommandWithCheck(
            "admin",
            this.withTimeLimit({ getLog: type }, operationOptions),
            { signal: operationOptions.signal }
        );

        // Trim ending newlines so that when we join the logs we don't insert empty lines
        // between messages.
        const logs = (result.log as string[]).slice(0, limit).map((l) => l.trimEnd());

        // Counts every line since the mongod started, so on a long-running server
        // it can outgrow int32 and arrive as a `Long`. MCP-534.
        const totalLinesWritten = bsonToNumber(result.totalLinesWritten) ?? 0;

        let message = `Found: ${totalLinesWritten} messages`;
        if (totalLinesWritten > limit) {
            message += ` (showing only the first ${limit})`;
        }
        return {
            content: formatUntrustedData(this.server.config, message, logs.join("\n")),
            structuredContent: {
                logs,
                totalLinesWritten,
                shownCount: logs.length,
            },
        };
    }
}
