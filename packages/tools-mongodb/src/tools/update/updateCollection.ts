import { z } from "zod";
import { ANY_ARRAY_ITEMS, formatUntrustedData } from "@mongodb-js/mcp-core";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type {
    CallToolResult,
    OperationType,
    ToolExecutionContext,
    UpdateCollectionMetadata,
} from "@mongodb-js/mcp-types";
import { connectionScopedArgsShape, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import { AnyAggregateStage } from "../../mongodbSchemas.js";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { ErrorCodes, MongoDBError } from "../../common/errors.js";
import {
    checkSourceExists,
    findNamespace,
    missingSourceNote,
    viewPipelineRules,
} from "../../helpers/viewDefinition.js";

const UpdateCollectionOutputSchema = {
    database: z.string().describe("The database of the collection or view"),
    collection: z.string().describe("The name of the collection or view that was updated"),
    newName: z.string().optional().describe("Rename only: the new name of the collection"),
    renamed: z.boolean().optional().describe("Rename only: whether the collection was renamed"),
    viewUpdated: z.boolean().optional().describe("View update only: whether the view definition was updated"),
    viewOn: z.string().optional().describe("View update only: the source of the view after the update"),
    pipeline: z
        .array(z.unknown())
        .meta(ANY_ARRAY_ITEMS)
        .optional()
        .describe("View update only: the pipeline of the view after the update"),
    sourceExists: z
        .boolean()
        .optional()
        .describe(
            "Only present, as false, when the new viewOn does not exist: the view returns no documents until the source collection or view is created. Omitted when the source exists, viewOn was not changed, or the check could not be performed."
        ),
};

export type UpdateCollectionOutput = z.infer<z.ZodObject<typeof UpdateCollectionOutputSchema>>;

const UpdateCollectionArgsShapeVariants = connectionScopedArgsShape({
    database: z.string().describe("Both cases: database name"),
    collection: z.string().describe("Both cases: name of the collection to rename, or of the view to change"),
    newName: z
        .string()
        .optional()
        .describe("Renaming a collection: the new name for the collection. Views cannot be renamed."),
    dropTarget: z
        .boolean()
        .optional()
        .default(false)
        .describe("Renaming a collection, only with newName: if true, drops the target collection if it exists"),
    viewOn: z
        .string()
        .optional()
        .describe(
            "Changing a view: the new source collection or view, in the same database. When changing a view, give both viewOn and pipeline: deployments with authentication enabled, such as Atlas, reject a change with only one of them. To keep one unchanged, pass its current value as shown by list-collections. Pass only the name, without a 'db.' prefix."
        ),
    pipeline: z.array(AnyAggregateStage).optional().describe(`\
Changing a view: the new pipeline of the view. When changing a view, give both viewOn and pipeline: deployments with authentication enabled, such as Atlas, reject a change with only one of them. To keep one unchanged, pass its current value as shown by list-collections. It fully replaces the existing pipeline, so pass the complete pipeline, not just the changes. An empty array does not mean "unchanged": it replaces the definition with an empty pipeline, so the view mirrors its source. ${viewPipelineRules}`),
});

type Args = ToolArgs<ReturnType<UpdateCollectionTool["argsShape"]>>;

export class UpdateCollectionTool extends MongoDBToolBase {
    static toolName = "update-collection";
    public description =
        "Renames a collection (newName, optionally dropTarget), or changes the definition of a view (viewOn and pipeline together: give both, passing the current value for the one that stays the same). The action is worked out from the arguments given. Only renames and view changes are supported: other collection settings such as validators or TTL cannot be changed with this tool, and a view's collation is fixed when it is created. Views cannot be renamed.";
    public argsShape(): typeof UpdateCollectionArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(UpdateCollectionArgsShapeVariants);
    }
    public override outputSchema(): typeof UpdateCollectionOutputSchema {
        return UpdateCollectionOutputSchema;
    }

    static operationType: OperationType = "update";

    /** The action requested by the arguments, or undefined when they request nothing. */
    private static resolveAction(args: {
        newName?: string;
        viewOn?: string;
        pipeline?: unknown;
    }): "rename" | "view" | undefined {
        if (args.newName !== undefined) {
            return "rename";
        }
        if (args.viewOn !== undefined || args.pipeline !== undefined) {
            return "view";
        }
        return undefined;
    }

    protected async execute(
        args: Args,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const { connectionId, database, collection, newName, dropTarget, viewOn, pipeline } = args;
        const action = UpdateCollectionTool.resolveAction(args);

        if (dropTarget === true && newName === undefined) {
            throw new MongoDBError(ErrorCodes.InvalidArgument, "dropTarget only applies to renames (with newName).");
        }
        if (action === undefined) {
            throw new MongoDBError(
                ErrorCodes.InvalidArgument,
                "Nothing to update. Set newName to rename a collection, or viewOn and/or pipeline to change a view."
            );
        }
        if (action === "rename" && (viewOn !== undefined || pipeline !== undefined)) {
            throw new MongoDBError(
                ErrorCodes.InvalidArgument,
                "newName cannot be combined with viewOn or pipeline. Rename a collection and change a view with separate calls."
            );
        }

        if (action === "rename") {
            return await this.rename({ connectionId, database, collection, newName: newName as string, dropTarget });
        }
        return await this.updateView({ connectionId, database, collection, viewOn, pipeline }, context);
    }

    private async rename({
        connectionId,
        database,
        collection,
        newName,
        dropTarget,
    }: {
        connectionId: string;
        database: string;
        collection: string;
        newName: string;
        dropTarget: boolean;
    }): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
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
            structuredContent: { database, collection, newName: result.collectionName, renamed: true },
        };
    }

    private async updateView(
        {
            connectionId,
            database,
            collection,
            viewOn,
            pipeline,
        }: {
            connectionId: string;
            database: string;
            collection: string;
            viewOn?: string;
            pipeline?: Record<string, unknown>[];
        },
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        if (pipeline !== undefined) {
            this.assertMqlIsAllowed(this.resolveConfig(context), pipeline);
        }

        const provider = await this.resolveConnection(connectionId);
        // After resolving the connection: on a lazy connection the time limit is only known by then.
        const operationOptions = await this.getOperationOptions(context.request, connectionId);

        const sourceExists =
            viewOn !== undefined
                ? await checkSourceExists(provider, { database, source: viewOn, options: operationOptions })
                : undefined;

        await provider.runCommandWithCheck(
            database,
            this.withTimeLimit(
                {
                    collMod: collection,
                    ...(viewOn !== undefined ? { viewOn } : {}),
                    ...(pipeline !== undefined ? { pipeline } : {}),
                },
                await this.getWriteOperationOptions(connectionId)
            )
        );

        // Read the definition back, because viewOn and pipeline can each be given alone. Every error,
        // including an abort, is swallowed: the view has already been changed, so this must not report a failure.
        const updated = await findNamespace(provider, { database, name: collection, options: operationOptions });
        const currentViewOn = updated?.viewOn ?? viewOn;
        // The pipeline argument is parsed into BSON, so it is converted back to keep types such as dates.
        const currentPipeline = updated?.pipeline ?? (pipeline !== undefined ? bsonToJson(pipeline) : undefined);

        // Plain text only has the viewOn the caller passed. A source read back from the database is untrusted.
        let text = `View "${collection}" updated in database "${database}".`;
        if (viewOn !== undefined) {
            text += ` It is now defined on "${viewOn}".`;
        }
        if (sourceExists === false && viewOn !== undefined) {
            text += ` ${missingSourceNote(viewOn, database)}`;
        }

        const sourceFromDatabase =
            viewOn === undefined && updated?.viewOn !== undefined
                ? formatUntrustedData(
                      this.server.config,
                      `View "${collection}" updated in database "${database}". Its source is given below:`,
                      JSON.stringify({ viewOn: updated.viewOn })
                  )
                : undefined;

        return {
            content: sourceFromDatabase ?? [{ type: "text", text }],
            structuredContent: {
                database,
                collection,
                viewUpdated: true,
                ...(currentViewOn !== undefined ? { viewOn: currentViewOn } : {}),
                ...(currentPipeline !== undefined ? { pipeline: currentPipeline } : {}),
                ...(sourceExists === false ? { sourceExists } : {}),
            },
        };
    }

    protected override async handleError(error: unknown, args: Args): Promise<CallToolResult> {
        const codeName = error instanceof Error ? (error as { codeName?: string }).codeName : undefined;
        // These replacements are for renames only. For view changes MongoDB's own error is returned.
        const text = ((): string | undefined => {
            if (UpdateCollectionTool.resolveAction(args) !== "rename") {
                return undefined;
            }
            switch (codeName) {
                case "NamespaceNotFound":
                    return `Cannot update "${args.collection}" because it doesn't exist in database "${args.database}".`;
                case "NamespaceExists":
                    return 'Cannot rename the requested collection because the target collection already exists. If you want to overwrite it, set the "dropTarget" argument to true.';
                default:
                    return undefined;
            }
        })();
        if (text) {
            return { content: [{ type: "text", text }], isError: true };
        }
        // MongoDB's own message, e.g. "View cycle detected: ...", is passed through as is.
        return super.handleError(error, args);
    }

    protected override async resolveTelemetryMetadata(
        args: Args,
        { result }: { result: ToolResult<typeof UpdateCollectionOutputSchema> }
    ): Promise<UpdateCollectionMetadata> {
        return {
            ...(await super.resolveTelemetryMetadata(args, { result })),
            update_action: UpdateCollectionTool.resolveAction(args),
        };
    }
}
