import { z } from "zod";
import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { checkIndexUsage } from "../../helpers/indexCheck.js";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";
import { zEJSON } from "../../args.js";

const UpdateManyOutputSchema = {
    database: z.string(),
    collection: z.string(),
    matchedCount: z.number(),
    modifiedCount: z.number(),
    upsertedCount: z.number(),
    upsertedId: z.string().optional(),
};

export type UpdateManyOutput = z.infer<z.ZodObject<typeof UpdateManyOutputSchema>>;

const UpdateManyArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    filter: zEJSON()
        .optional()
        .describe(
            "The selection criteria for the update, matching the syntax of the filter argument of db.collection.updateOne()"
        ),
    update: zEJSON().describe(
        "An update document describing the modifications to apply using update operator expressions"
    ),
    upsert: z
        .boolean()
        .optional()
        .describe("Controls whether to insert a new document if no documents match the filter"),
});

export class UpdateManyTool extends MongoDBToolBase {
    static toolName = "update-many";
    public title = "Update Documents";
    public description =
        "Updates all documents that match the specified filter for a collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider updating them in batches.";
    public override outputSchema(): typeof UpdateManyOutputSchema {
        return UpdateManyOutputSchema;
    }
    public argsShape(): typeof UpdateManyArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(UpdateManyArgsShapeVariants);
    }
    static operationType: OperationType = "update";

    protected async execute(
        { connectionId, database, collection, filter, update, upsert }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const writeOptions = await this.getWriteOperationOptions(connectionId);

        this.assertMqlIsAllowed(this.resolveConfig(context), filter, update);

        // Check if update operation uses an index if enabled
        if (this.server.config.indexCheck) {
            await checkIndexUsage({
                database,
                collection,
                operation: "updateMany",
                explainCallback: async () => {
                    return provider.runCommandWithCheck(
                        database,
                        this.withTimeLimit(
                            {
                                explain: {
                                    update: collection,
                                    updates: [
                                        {
                                            q: filter || {},
                                            u: update,
                                            upsert: upsert || false,
                                            multi: true,
                                        },
                                    ],
                                },
                                verbosity: "queryPlanner",
                            },
                            writeOptions
                        )
                    );
                },
                logger: this.server.logger,
            });
        }

        const result = await provider.updateMany(database, collection, filter, update, {
            upsert,
            ...writeOptions,
        });

        // The driver forwards the server's count unchanged rather than computing
        // it, so a `Long` here is possible and would fail the `z.number()` output
        // schema. MCP-534.
        // `upsertedCount` really is driver-side (an array length), so it is fine.
        const matchedCount = bsonToNumber(result.matchedCount) ?? 0;
        const modifiedCount = bsonToNumber(result.modifiedCount) ?? 0;
        const { upsertedCount } = result;

        let message: string;
        if (matchedCount === 0 && modifiedCount === 0 && upsertedCount === 0) {
            message = "No documents matched the filter.";
        } else {
            message = `Matched ${matchedCount} document(s).`;
            if (modifiedCount > 0) {
                message += ` Modified ${modifiedCount} document(s).`;
            }
            if (upsertedCount > 0) {
                message += ` Upserted ${upsertedCount} document with id: ${result.upsertedId?.toString()}.`;
            }
        }

        return {
            content: [
                {
                    text: message,
                    type: "text",
                },
            ],
            structuredContent: {
                database,
                collection,
                matchedCount,
                modifiedCount,
                upsertedCount,
                upsertedId: result.upsertedId?.toString(),
            },
        };
    }
}
