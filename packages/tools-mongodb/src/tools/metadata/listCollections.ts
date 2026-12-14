import { connectionScopedArgsShape, DBOperationArgs, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { ANY_ADDITIONAL_PROPERTIES, ANY_ARRAY_ITEMS, formatUntrustedData } from "@mongodb-js/mcp-core";
import { parseNamespaceEntry } from "../../helpers/viewDefinition.js";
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
            collation: z
                .record(z.string(), z.unknown())
                .meta(ANY_ADDITIONAL_PROPERTIES)
                .optional()
                .describe(
                    "The default collation, only present when one is set, with the keys create-collection accepts"
                ),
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
        const collections = (
            await provider.listCollections(database, {}, await this.getOperationOptions(request, connectionId))
        ).map((col): ListCollectionsOutput["collections"][number] => {
            const type = typeof col.type === "string" ? col.type : "collection";
            const entry: ListCollectionsOutput["collections"][number] = { name: col.name as string, type };
            const info = parseNamespaceEntry(col);
            if (type === "view") {
                if (info.viewOn !== undefined) {
                    entry.viewOn = info.viewOn;
                }
                if (info.pipeline !== undefined) {
                    entry.pipeline = info.pipeline;
                }
            }
            if (info.collation !== undefined) {
                entry.collation = info.collation;
            }
            return entry;
        });

        if (collections.length === 0) {
            return {
                content: [
                    {
                        type: "text",
                        text: `Found 0 collections for the requested database. To create a collection or view, use the "create-collection" tool.`,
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
