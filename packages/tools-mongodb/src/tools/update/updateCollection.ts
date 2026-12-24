import { z } from "zod";
import { ANY_ARRAY_ITEMS } from "@mongodb-js/mcp-core";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type {
    CallToolResult,
    OperationType,
    ToolExecutionContext,
    UpdateCollectionMetadata,
} from "@mongodb-js/mcp-types";
import { connectionScopedArgsShape, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import { AnyAggregateStage } from "../../mongodbSchemas.js";
import { zSingleDiscriminatedUnion } from "../../args.js";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { ErrorCodes, MongoDBError } from "../../common/errors.js";
import { withSourceCheck, findNamespace, missingSourceNote, viewPipelineRules } from "../../helpers/viewDefinition.js";

const UpdateCollectionOutputSchema = {
    database: z.string().describe("The database of the collection or view"),
    collection: z.string().describe("The name of the collection or view that was updated"),
    update: z
        .discriminatedUnion("type", [
            z.object({
                type: z.literal("rename"),
                newName: z.string().describe("The new name of the collection"),
                renamed: z.boolean().describe("Whether the collection was renamed"),
            }),
            z.object({
                type: z.literal("view"),
                viewOn: z.string().describe("The source of the view after the update"),
                pipeline: z
                    .array(z.unknown())
                    .meta(ANY_ARRAY_ITEMS)
                    .describe("The pipeline of the view after the update"),
                sourceExists: z
                    .boolean()
                    .optional()
                    .describe(
                        "Only present, as false, when the new viewOn does not exist. Omitted when the source exists or the check could not be performed."
                    ),
            }),
        ])
        .describe("What was updated"),
};

export type UpdateCollectionOutput = z.infer<z.ZodObject<typeof UpdateCollectionOutputSchema>>;

const UpdateCollectionArgsShapeVariants = connectionScopedArgsShape({
    database: z.string().describe("Database name"),
    collection: z.string().describe("Name of the collection to rename, or of the view to change"),
    update: zSingleDiscriminatedUnion("type", [
        z.object({
            type: z.literal("rename"),
            newName: z.string().describe("The new name for the collection"),
            dropTarget: z.boolean().default(false).describe("If true, drops the target collection if it exists"),
        }),
        z.object({
            type: z.literal("view"),
            viewOn: z
                .string()
                .describe(
                    "The source collection or view of the view, in the same database (name only, no 'db.' prefix). Always give both viewOn and pipeline, as deployments with authentication enabled, such as Atlas, reject a change with only one of them. To keep one unchanged, pass its current value as shown by list-collections."
                ),
            pipeline: z
                .array(AnyAggregateStage)
                .describe(
                    `The complete pipeline of the view. It fully replaces the existing pipeline, and an empty array makes the view mirror its source. ${viewPipelineRules}`
                ),
        }),
    ]).describe("What to update: rename a collection, or change the definition of a view"),
});

type Args = ToolArgs<ReturnType<UpdateCollectionTool["argsShape"]>>;
/** The arguments that say which collection or view, on which connection. */
type Target = Pick<Args, "connectionId" | "database" | "collection">;
/** One variant of the `update` argument, by its type. */
type UpdateOf<Type extends Args["update"][number]["type"]> = Extract<Args["update"][number], { type: Type }>;

export class UpdateCollectionTool extends MongoDBToolBase {
    static toolName = "update-collection";
    public title = "Update Collection";
    public description =
        "Updates a collection or a view. Set update to one of: a rename of a collection (newName, and dropTarget to replace an existing target), or a change to a view's definition (viewOn and pipeline). Views cannot be renamed, and no other settings can be changed.";
    public argsShape(): typeof UpdateCollectionArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(UpdateCollectionArgsShapeVariants);
    }
    public override outputSchema(): typeof UpdateCollectionOutputSchema {
        return UpdateCollectionOutputSchema;
    }

    static operationType: OperationType = "update";

    protected async execute(
        { connectionId, database, collection, update: updates }: Args,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const update = updates[0];
        if (!update) {
            throw new MongoDBError(
                ErrorCodes.InvalidArgument,
                "No update provided. Expected a rename or a view change."
            );
        }
        if (update.type === "rename") {
            return await this.rename({ connectionId, database, collection, ...update });
        }
        return await this.updateView({ connectionId, database, collection, ...update }, context);
    }

    private async rename({
        connectionId,
        database,
        collection,
        newName,
        dropTarget,
    }: Target & Omit<UpdateOf<"rename">, "type">): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        if (dropTarget && this.server.config.disabledTools.includes("delete")) {
            // Renaming with `dropTarget: true` drops the existing target collection, which is a
            // destructive delete operation. Since this tool's operation type is `update`, it remains
            // available even when delete operations are disabled, so reject `dropTarget` in that case
            // to prevent it from being used to drop a collection through the back door.
            throw new MongoDBError(
                ErrorCodes.ForbiddenWriteOperation,
                "When 'delete' operations are disabled, you can not rename a collection with 'dropTarget' set to true, as it would drop the target collection."
            );
        }

        const provider = await this.resolveConnection(connectionId);
        const result = await provider.renameCollection(database, collection, newName, {
            dropTarget,
            ...(await this.getWriteOperationOptions(connectionId)),
        });

        return {
            content: [
                {
                    type: "text",
                    text: `Collection "${collection}" renamed to "${result.collectionName}" in database "${database}".`,
                },
            ],
            structuredContent: {
                database,
                collection,
                update: { type: "rename", newName: result.collectionName, renamed: true },
            },
        };
    }

    private async updateView(
        { connectionId, database, collection, viewOn, pipeline }: Target & Omit<UpdateOf<"view">, "type">,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        this.assertMqlIsAllowed(this.resolveConfig(context), pipeline);

        const provider = await this.resolveConnection(connectionId);
        // After resolving the connection: on a lazy connection the time limit is only known by then.
        const operationOptions = await this.getOperationOptions(context.request, connectionId);

        const writeOptions = await this.getWriteOperationOptions(connectionId);
        const { sourceExists } = await withSourceCheck(provider, {
            database,
            source: viewOn,
            options: operationOptions,
            write: () =>
                provider.runCommandWithCheck(
                    database,
                    this.withTimeLimit({ collMod: collection, viewOn, pipeline }, writeOptions)
                ),
        });

        // Read the definition back to report what is stored. Every error, including an abort, is swallowed: the view
        // has already been changed, so this must not report a failure.
        const updated = await findNamespace(provider, { database, name: collection, options: operationOptions });
        // The pipeline argument is parsed into BSON, so it is converted back to keep types such as dates.
        const currentPipeline = updated?.pipeline ?? bsonToJson(pipeline);

        let text = `View "${collection}" updated in database "${database}". It is now defined on "${viewOn}".`;
        if (sourceExists === false) {
            text += ` ${missingSourceNote(viewOn, database)}`;
        }

        return {
            content: [{ type: "text", text }],
            structuredContent: {
                database,
                collection,
                update: {
                    type: "view",
                    viewOn: updated?.viewOn ?? viewOn,
                    pipeline: currentPipeline,
                    // Only the actionable case is reported: both "exists" and "could not be checked" are omitted.
                    ...(sourceExists === false ? { sourceExists } : {}),
                },
            },
        };
    }

    protected override async handleError(error: unknown, args: Args): Promise<CallToolResult> {
        const update = args.update[0];
        // For view changes MongoDB's own error is returned.
        if (update?.type !== "rename") {
            return super.handleError(error, args);
        }

        const codeName = error instanceof Error ? (error as { codeName?: string }).codeName : undefined;
        const text = ((): string | undefined => {
            switch (codeName) {
                case "NamespaceNotFound":
                    return `Cannot update "${args.collection}" because it doesn't exist in database "${args.database}".`;
                case "NamespaceExists":
                    return 'Cannot rename the requested collection because the target collection already exists. If you want to overwrite it, set the "dropTarget" argument to true.';
                default:
                    return undefined;
            }
        })();
        const result: CallToolResult = text
            ? { content: [{ type: "text", text }], isError: true }
            : // MongoDB's own message is passed through as is.
              await super.handleError(error, args);

        const structuredContent: UpdateCollectionOutput = {
            database: args.database,
            collection: args.collection,
            update: { type: "rename", newName: update.newName, renamed: false },
        };
        return { ...result, structuredContent };
    }

    protected override async resolveTelemetryMetadata(
        args: Args,
        { result }: { result: ToolResult<typeof UpdateCollectionOutputSchema> }
    ): Promise<UpdateCollectionMetadata> {
        return {
            ...(await super.resolveTelemetryMetadata(args, { result })),
            update_action: args.update[0]?.type,
        };
    }
}
