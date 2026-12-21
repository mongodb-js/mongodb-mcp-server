import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { z } from "zod";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";

const CollectionStorageSizeOutputSchema = {
    size: z.number(),
    units: z.string(),
};

export type CollectionStorageSizeOutput = z.infer<z.ZodObject<typeof CollectionStorageSizeOutputSchema>>;

const CollectionStorageSizeArgsShapeVariants = connectionScopedArgsShape(CollOperationArgs);

export class CollectionStorageSizeTool extends MongoDBToolBase {
    static toolName = "collection-storage-size";
    public title = "Get Collection Storage Size";
    public description = "Gets the size of the collection";
    public argsShape(): typeof CollectionStorageSizeArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(CollectionStorageSizeArgsShapeVariants);
    }
    public override outputSchema(): typeof CollectionStorageSizeOutputSchema {
        return CollectionStorageSizeOutputSchema;
    }

    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId, database, collection }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const [{ value }] = (await provider
            .aggregate(
                database,
                collection,
                [
                    { $collStats: { storageStats: {} } },
                    { $group: { _id: null, value: { $sum: "$storageStats.size" } } },
                ],
                {
                    ...(await this.getOperationOptions(request, connectionId)),
                }
            )
            .toArray()) as [{ value: unknown }];

        // `$sum` over int64 inputs returns a `Long`, which supports neither the
        // division in `getStats` nor the `toFixed` below. Reaching the `?? 0`
        // would need a collection over 9 PB. MCP-534.
        const { units, value: scaledValue } = CollectionStorageSizeTool.getStats(bsonToNumber(value) ?? 0);

        return {
            content: [
                {
                    text: `The size of the requested namespace is \`${scaledValue.toFixed(2)} ${units}\``,
                    type: "text",
                },
            ],
            structuredContent: {
                size: scaledValue,
                units,
            },
        };
    }

    protected async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        if (error instanceof Error && "codeName" in error && error.codeName === "NamespaceNotFound") {
            return {
                content: [
                    {
                        text: "The size of the requested namespace cannot be determined because the collection does not exist.",
                        type: "text",
                    },
                ],
                isError: true,
            };
        }

        return super.handleError(error, args);
    }

    private static getStats(value: number): { value: number; units: string } {
        const kb = 1024;
        const mb = kb * 1024;
        const gb = mb * 1024;

        if (value > gb) {
            return { value: value / gb, units: "GB" };
        }

        if (value > mb) {
            return { value: value / mb, units: "MB" };
        }
        if (value > kb) {
            return { value: value / kb, units: "KB" };
        }
        return { value, units: "bytes" };
    }
}
