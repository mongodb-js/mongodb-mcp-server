import { connectionScopedArgsShape, DBOperationArgs, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { ANY_ADDITIONAL_PROPERTIES, ANY_ARRAY_ITEMS, formatUntrustedData } from "@mongodb-js/mcp-core";
import { parseNamespaceEntry } from "../../helpers/viewDefinition.js";
import { z } from "zod";

const collationOutput = z
    .record(z.string(), z.unknown())
    .meta(ANY_ADDITIONAL_PROPERTIES)
    .optional()
    .describe(
        "The default collation, only present when one is set, with the keys MongoDB accepts as collation input (server-generated keys such as version are left out)"
    );

const ListCollectionsOutputSchema = {
    collections: z.array(
        z.union([
            z.object({
                name: z.string(),
                type: z.literal("view"),
                viewOn: z.string().describe("The source collection or view"),
                pipeline: z.array(z.unknown()).meta(ANY_ARRAY_ITEMS).describe("The pipeline that defines the view"),
                collation: collationOutput,
            }),
            z.object({
                name: z.string(),
                type: z
                    .string()
                    .describe(
                        'Any type other than "view", as reported by the server, e.g. "collection" or "timeseries"'
                    ),
                collation: collationOutput,
            }),
        ])
    ),
    totalCount: z.number(),
};

export type ListCollectionsOutput = z.infer<z.ZodObject<typeof ListCollectionsOutputSchema>>;

const ListCollectionsArgsShapeVariants = connectionScopedArgsShape(DBOperationArgs);

export class ListCollectionsTool extends MongoDBToolBase {
    static toolName = "list-collections";
    public title = "List Collections";
    public description = "List all collections and views for a given database";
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
            const info = parseNamespaceEntry(col);
            const type = info.type ?? "collection";
            const collation = info.collation !== undefined ? { collation: info.collation } : {};
            // A view the server reports without its source or pipeline (not expected) is listed without them,
            // so that it still passes the output validation.
            if (type === "view" && info.viewOn !== undefined && info.pipeline !== undefined) {
                return { name: col.name as string, type, viewOn: info.viewOn, pipeline: info.pipeline, ...collation };
            }
            return { name: col.name as string, type, ...collation };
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
