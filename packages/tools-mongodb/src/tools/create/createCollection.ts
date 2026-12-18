import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import { ANY_ADDITIONAL_PROPERTIES, ANY_ARRAY_ITEMS, formatUntrustedData } from "@mongodb-js/mcp-core";
import type { CallToolResult, CollectionMetadata, OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { AnyAggregateStage } from "../../mongodbSchemas.js";
import {
    collationKeyGuidance,
    withSourceCheck,
    missingSourceNote,
    viewPipelineRules,
} from "../../helpers/viewDefinition.js";
import type { CollationOptions, CreateCollectionOptions } from "mongodb";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const CreateCollectionOutputSchema = {
    database: z.string().describe("The database the collection or view was created in"),
    collection: z.string().describe("The name of the created collection or view"),
    created: z.boolean().describe("Whether the create command succeeded"),
    type: z.enum(["collection", "view"]).describe("Whether a collection or a view was created"),
    viewOn: z.string().optional().describe("For views: the source collection or view the pipeline runs on"),
    pipeline: z
        .array(z.unknown())
        .meta(ANY_ARRAY_ITEMS)
        .optional()
        .describe("For views: the pipeline that defines the view"),
    collation: z
        .record(z.string(), z.unknown())
        .meta(ANY_ADDITIONAL_PROPERTIES)
        .optional()
        .describe("The default collation, when one was set"),
    sourceExists: z
        .boolean()
        .optional()
        .describe(
            "Only present, as false, when viewOn does not exist. Omitted when the source exists or the check could not be performed."
        ),
};

export type CreateCollectionOutput = z.infer<z.ZodObject<typeof CreateCollectionOutputSchema>>;

// The "Defaults to []" below is applied in execute, not with .default([]): a schema default would also send a
// pipeline when creating a plain collection.
const pipelineDescription = `Only with viewOn: the aggregation pipeline that defines the view. Defaults to [], which mirrors the source. ${viewPipelineRules}`;

const CollationSchema = z
    .record(z.string(), z.unknown())
    .meta(ANY_ADDITIONAL_PROPERTIES)
    .describe(
        `Default collation for the collection or view, passed to MongoDB as is. A view doesn't inherit its source's collation, and it can't be changed later.
${collationKeyGuidance}`
    )
    .optional();

const CreateCollectionArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    collection: z.string().describe("Name of the collection or view to create."),
    viewOn: z
        .string()
        .optional()
        .describe(
            "Set only to create a view: the source collection or view in the same database (name only, no 'db.' prefix). Leave unset to create a collection."
        ),
    pipeline: z.array(AnyAggregateStage).optional().describe(pipelineDescription),
    collation: CollationSchema,
});

export class CreateCollectionTool extends MongoDBToolBase {
    static toolName = "create-collection";
    public description =
        "Creates a collection or a view in a database. If the database doesn't exist, it will be created automatically. Without viewOn, it creates a collection; with viewOn, it creates a view on that source, defined by pipeline.";
    public argsShape(): typeof CreateCollectionArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(CreateCollectionArgsShapeVariants);
    }
    public override outputSchema(): typeof CreateCollectionOutputSchema {
        return CreateCollectionOutputSchema;
    }

    static operationType: OperationType = "create";

    protected async execute(
        {
            connectionId,
            collection,
            database,
            viewOn,
            pipeline,
            collation,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        // The server validates the combination of arguments (e.g. pipeline without viewOn, $out/$merge in a
        // view pipeline) and its own errors are returned as is.
        // The collation is passed to MongoDB as is, so that MongoDB reports invalid keys and values.
        const collationOption = collation ? { collation: collation as unknown as CollationOptions } : {};
        const viewPipeline = viewOn !== undefined ? (pipeline ?? []) : pipeline;
        if (viewPipeline !== undefined) {
            // A view persists its pipeline and runs it on every read, so server-side JS must be
            // rejected at creation time or `disableServerSideJs` would be bypassed permanently.
            this.assertMqlIsAllowed(this.resolveConfig(context), viewPipeline);
        }

        const provider = await this.resolveConnection(connectionId);
        const writeOptions = await this.getWriteOperationOptions(connectionId);

        if (viewOn === undefined) {
            const options = {
                ...(viewPipeline !== undefined ? { pipeline: viewPipeline } : {}),
                ...collationOption,
            } satisfies CreateCollectionOptions;
            await provider.createCollection(database, collection, { ...options, ...writeOptions });

            return {
                content: [{ type: "text", text: `Collection "${collection}" created in database "${database}".` }],
                structuredContent: {
                    database,
                    collection,
                    created: true,
                    type: "collection",
                    ...(collation ? { collation } : {}),
                },
            };
        }

        // The write options carry no abort signal, so an abort cannot stop the write once it has started.
        const { sourceExists } = await withSourceCheck(provider, {
            database,
            source: viewOn,
            options: await this.getOperationOptions(context.request, connectionId),
            write: () =>
                provider.createCollection(database, collection, {
                    viewOn,
                    pipeline: viewPipeline,
                    ...collationOption,
                    ...writeOptions,
                }),
        });

        let text = `View "${collection}" created in database "${database}" on "${viewOn}".`;
        if (sourceExists === false) {
            text += ` ${missingSourceNote(viewOn, database)}`;
        }

        return {
            content: [{ type: "text", text }],
            structuredContent: {
                database,
                collection,
                created: true,
                type: "view",
                viewOn,
                // The pipeline is parsed into BSON, so it is converted back to keep types such as dates.
                pipeline: bsonToJson(viewPipeline as unknown[]),
                ...(collation ? { collation } : {}),
                // Only the actionable case is reported: both "exists" and "could not be checked" are omitted.
                ...(sourceExists === false ? { sourceExists } : {}),
            },
        };
    }

    protected override async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        // A collation conflict can only come from a view definition (a view's collation must match the views it
        // reads), so a plain collection, which has no source, never gets the note.
        if (args.viewOn !== undefined && this.isCollationMismatchError(error)) {
            const [result, source] = await Promise.all([
                super.handleError(error, args),
                this.describeSourceCollation(args, args.viewOn),
            ]);
            if (!source) {
                return result;
            }
            return {
                ...result,
                content: [
                    ...result.content,
                    // The source's name and collation are read from the database, so they are untrusted.
                    ...formatUntrustedData(
                        this.server.config,
                        "A view defined on another view must use the same collation as that view. The source view and its collation (null means none, binary comparison):",
                        JSON.stringify(source)
                    ),
                ],
            };
        }

        return super.handleError(error, args);
    }

    /**
     * The server reports a collation conflict between a view and its source view as the generic
     * `OptionNotSupportedOnView` (code 167), both when the collation differs and when it is
     * omitted, so the message is checked as well.
     */
    private isCollationMismatchError(error: unknown): boolean {
        if (!(error instanceof Error)) {
            return false;
        }
        const { code, codeName } = error as { code?: unknown; codeName?: unknown };
        return (
            (code === 167 || codeName === "OptionNotSupportedOnView") && /conflicting collation/i.test(error.message)
        );
    }

    /**
     * Best-effort lookup of the source view's collation, for the case where it is what conflicts with the
     * requested one. Returns undefined, so that the server error is returned alone, when the lookup fails,
     * when the source is not a view (a view does not inherit the collation of a collection, so a collection
     * is never the culprit), and when the source's collation is the requested one: the conflict then comes
     * from another view that the pipeline reads (e.g. through $lookup or $unionWith), which the server
     * message names.
     */
    private async describeSourceCollation(
        { connectionId, database, collation }: ToolArgs<ReturnType<typeof this.argsShape>>,
        viewOn: string
    ): Promise<{ view: string; collation: unknown } | undefined> {
        const source = await this.findNamespaceForError(connectionId, { database, name: viewOn });
        if (!source || source.type !== "view") {
            return undefined;
        }
        if (CreateCollectionTool.sameCollation(collation, source.collation)) {
            return undefined;
        }
        return { view: viewOn, collation: source.collation ?? null };
    }

    /**
     * The server stores a collation expanded with defaults (strength, caseLevel, ...), so the requested
     * one matches when every key the user set has the stored value. Missing counts as none on both sides.
     */
    private static sameCollation(
        requested: Record<string, unknown> | undefined,
        stored: Record<string, unknown> | undefined
    ): boolean {
        // Locale "simple" is binary comparison, the same as no collation.
        const isNone = (collation?: Record<string, unknown>): collation is undefined | { locale: "simple" } =>
            !collation || collation["locale"] === "simple";
        if (isNone(requested) || isNone(stored)) {
            return isNone(requested) && isNone(stored);
        }
        // Intended: only the keys the user set are compared. The server stores the defaults of the others.
        return Object.entries(requested).every(([key, value]) => isDeepStrictEqual(stored[key], value));
    }

    protected override async resolveTelemetryMetadata(
        args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { result }: { result: ToolResult<typeof CreateCollectionOutputSchema> }
    ): Promise<CollectionMetadata> {
        return {
            ...(await super.resolveTelemetryMetadata(args, { result })),
            // Worked out from the args, not the result, so that failed calls are tagged too.
            collection_type: args.viewOn !== undefined ? "view" : "collection",
        };
    }
}
