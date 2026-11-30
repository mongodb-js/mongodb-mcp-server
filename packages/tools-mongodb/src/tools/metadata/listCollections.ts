import { connectionScopedArgsShape, DBOperationArgs, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { ANY_ARRAY_ITEMS, formatUntrustedData } from "@mongodb-js/mcp-core";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { z } from "zod";

const ListCollectionsOutputSchema = {
    collections: z.array(
        z.object({
            name: z.string(),
            type: z.string().describe('Namespace type as reported by the server: "collection", "view" or "timeseries"'),
            viewOn: z.string().optional().describe("For views: the source collection or view"),
            pipeline: z
                .array(z.unknown())
                .meta(ANY_ARRAY_ITEMS)
                .optional()
                .describe("For views: the pipeline that defines the view"),
        })
    ),
    totalCount: z.number(),
};

export type ListCollectionsOutput = z.infer<z.ZodObject<typeof ListCollectionsOutputSchema>>;

const ListCollectionsArgsShapeVariants = connectionScopedArgsShape(DBOperationArgs);

export class ListCollectionsTool extends MongoDBToolBase {
    static toolName = "list-collections";
    public description = "List all collections for a given database";
    public argsShape(): typeof ListCollectionsArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(ListCollectionsArgsShapeVariants);
    }
    public override outputSchema(): typeof ListCollectionsOutputSchema {
        return ListCollectionsOutputSchema;
    }

    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId, database }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const collections = (await provider.listCollections(database, {}, { signal: request.signal })).map(
            (col): ListCollectionsOutput["collections"][number] => {
                const type = typeof col.type === "string" ? col.type : "collection";
                const entry: ListCollectionsOutput["collections"][number] = { name: col.name as string, type };
                if (type === "view") {
                    const options = col.options as { viewOn?: unknown; pipeline?: unknown } | undefined;
                    if (typeof options?.viewOn === "string") {
                        entry.viewOn = options.viewOn;
                    }
                    if (Array.isArray(options?.pipeline)) {
                        entry.pipeline = bsonToJson(options.pipeline as unknown[]);
                    }
                }
                return entry;
            }
        );

        if (collections.length === 0) {
            return {
                content: [
                    {
                        type: "text",
                        text: `Found 0 collections for the requested database. To create a collection, use the "create-collection" tool. To create a view, use the "create-view" tool.`,
                    },
                ],
                structuredContent: {
                    collections: [],
                    totalCount: 0,
                },
            };
        }

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${collections.length} collections in the requested database.`,
                JSON.stringify({ database, collections })
            ),
            structuredContent: {
                collections,
                totalCount: collections.length,
            },
        };
    }
}
