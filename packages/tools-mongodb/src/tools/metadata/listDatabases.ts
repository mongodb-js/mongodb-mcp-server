import { connectionScopedArgsShape, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { z } from "zod";

export const ListDatabasesOutputSchema = {
    databases: z.array(
        z.object({
            name: z.string(),
            size: z.number(),
        })
    ),
    totalCount: z.number(),
};

export type ListDatabasesOutput = z.infer<z.ZodObject<typeof ListDatabasesOutputSchema>>;

const ListDatabasesArgsShapeVariants = connectionScopedArgsShape({});

export class ListDatabasesTool extends MongoDBToolBase {
    static toolName = "list-databases";
    public title = "List Databases";
    public description = "List all databases for a MongoDB connection";
    public argsShape(): typeof ListDatabasesArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(ListDatabasesArgsShapeVariants);
    }
    public override outputSchema(): typeof ListDatabasesOutputSchema {
        return ListDatabasesOutputSchema;
    }
    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const operationOptions = await this.getOperationOptions(request, connectionId);
        const dbs = (await provider.listDatabases("", operationOptions)).databases as {
            name: string;
            // Can be a `Long`, which `Number()` would round silently. MCP-534.
            sizeOnDisk: unknown;
        }[];
        const databases = dbs.map((db) => ({
            name: db.name,
            // Reaching the `?? 0` would need a database over 9 PB on disk.
            size: bsonToNumber(db.sizeOnDisk) ?? 0,
        }));

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${databases.length} databases:`,
                JSON.stringify(databases)
            ),
            structuredContent: {
                databases,
                totalCount: databases.length,
            },
        };
    }
}
