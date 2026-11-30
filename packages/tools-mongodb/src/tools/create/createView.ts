import { connectionScopedArgsShape, DBOperationArgs, MongoDBToolBase, type IMongoDBConfig } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { CallToolResult, OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AnyAggregateStage } from "../../mongodbSchemas.js";
import { assertNoWriteStages } from "../../helpers/mqlGuards.js";
import { z } from "zod";

const CreateViewOutputSchema = {
    database: z.string().describe("The database the view was created in"),
    view: z.string().describe("The name of the created view"),
    viewOn: z.string().describe("The source collection or view the pipeline runs on"),
    created: z.boolean().describe("Whether the create command succeeded"),
    sourceExists: z
        .boolean()
        .optional()
        .describe(
            "Whether viewOn existed when the view was created. false means the source collection or view does not exist yet, so the view returns no documents until it is created. Omitted if the check could not be performed."
        ),
};

export type CreateViewOutput = z.infer<z.ZodObject<typeof CreateViewOutputSchema>>;

const pipelineDescription = `\
The aggregation pipeline that defines the view. An empty array creates a view that mirrors the source.
- $out and $merge are not allowed anywhere in a view pipeline.
- $search and $vectorSearch cannot be part of a view definition. Run them against the view afterwards on MongoDB 8.1+; on 8.0, run them against the source collection and reference the view's index by name.
- If the view will back a MongoDB Search or Vector Search index, use only $addFields, $set and $match (with $expr), and do not use $rand or $$USER_ROLES. Search indexes on views require MongoDB 8.0+, and 8.1+ to create them with the create-index tool.
- The view definition is visible to anyone who can list collections, so do not embed sensitive values.`;

const CollationObjectSchema = z.object({
    locale: z.string().describe('The ICU locale, e.g. "en" or "fr"'),
    caseLevel: z.boolean().optional(),
    caseFirst: z.enum(["upper", "lower", "off"]).optional(),
    strength: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("1 ignores case and diacritics, 2 ignores case, 3 (default) compares both"),
    numericOrdering: z.boolean().optional().describe('If true, "10" sorts after "9"'),
    alternate: z.enum(["non-ignorable", "shifted"]).optional(),
    maxVariable: z.enum(["punct", "space"]).optional(),
    backwards: z.boolean().optional(),
    normalization: z.boolean().optional(),
});

const CollationSchema = CollationObjectSchema.describe(
    "Default collation for the view. Views do not inherit the source collection's collation; without one, string comparisons are binary. All queries on the view use this collation and cannot override it. A view on another view must use the same collation."
).optional();

const CreateViewArgsShapeVariants = connectionScopedArgsShape({
    ...DBOperationArgs,
    view: z.string().describe("Name of the view to create"),
    viewOn: z
        .string()
        .describe(
            "Name of the source collection or view the pipeline runs on. Must be in the same database; pass only the name, without a 'db.' prefix (a dotted value is read as a collection literally named that way)."
        ),
    pipeline: z.array(AnyAggregateStage).describe(pipelineDescription),
    collation: CollationSchema,
});

export class CreateViewTool extends MongoDBToolBase {
    static toolName = "create-view";
    public description =
        "Creates a read-only view in a database. A view is defined by an aggregation pipeline that runs on a source collection or view in the same database. Use this tool, not create-collection, whenever the user asks for a view.";
    public argsShape(): typeof CreateViewArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(CreateViewArgsShapeVariants);
    }
    public override outputSchema(): typeof CreateViewOutputSchema {
        return CreateViewOutputSchema;
    }

    static operationType: OperationType = "create";

    protected async execute(
        { connectionId, database, view, viewOn, pipeline, collation }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        // A view persists its pipeline and runs it on every read, so server-side JS must be
        // rejected at creation time or `disableServerSideJs` would be bypassed permanently.
        this.assertMqlIsAllowed(this.resolveConfig(context), pipeline);
        assertNoWriteStages(
            pipeline,
            "Views cannot contain $out or $merge stages, because a view is read-only. Remove the stage, or use the aggregate tool to write results to a collection."
        );

        const provider = await this.resolveConnection(connectionId);

        let sourceExists: boolean | undefined;
        try {
            const found = await provider.listCollections(
                database,
                { name: viewOn },
                { nameOnly: true, signal: context.request.signal }
            );
            sourceExists = found.length > 0;
        } catch (error) {
            // The check is best-effort (e.g. the user may lack the listCollections privilege),
            // but a cancelled request must not go on to create the view.
            if (context.request.signal.aborted) {
                throw error;
            }
            sourceExists = undefined;
        }

        await provider.createCollection(database, view, {
            viewOn,
            pipeline,
            ...(collation ? { collation } : {}),
        });

        let text = `View "${view}" created in database "${database}" on "${viewOn}".`;
        if (sourceExists === false) {
            text += ` Warning: "${viewOn}" does not exist in database "${database}" yet, so the view will return no documents until it is created.`;
        }

        return {
            content: [{ type: "text", text }],
            structuredContent: {
                database,
                view,
                viewOn,
                created: true,
                ...(sourceExists !== undefined ? { sourceExists } : {}),
            },
        };
    }

    protected override async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        if (error instanceof Error && (error as { codeName?: string }).codeName === "NamespaceExists") {
            return {
                content: [
                    {
                        type: "text",
                        text: `Cannot create view "${args.view}": a collection or view with that name already exists in database "${args.database}". Choose a different name, or drop the existing one with the drop-collection tool first.`,
                    },
                ],
                isError: true,
            };
        }

        if (this.isCollationMismatchError(error)) {
            const sourceCollationPhrase = await this.describeSourceCollation(args);
            return {
                content: [
                    {
                        type: "text",
                        text: `Cannot create view "${args.view}" on "${args.viewOn}": a view defined on another view must use the same collation as that view.${sourceCollationPhrase} Pass the same collation, or omit collation only if "${args.viewOn}" has none.`,
                    },
                ],
                isError: true,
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
     * The server stores collations expanded and adds server-generated fields (e.g. `version`).
     * Keep only the keys the tool's collation schema accepts, so the hint can be passed back as is.
     */
    private toCollationInput(collation: Record<string, unknown>): Record<string, unknown> {
        const accepted = new Set(Object.keys(CollationObjectSchema.shape));
        return Object.fromEntries(Object.entries(collation).filter(([key]) => accepted.has(key)));
    }

    /**
     * Best-effort description of the source's collation. Any failure falls back to an empty
     * phrase so that the generic message is still returned.
     */
    private async describeSourceCollation({
        connectionId,
        database,
        viewOn,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): Promise<string> {
        try {
            const provider = await this.resolveConnection(connectionId);
            const [source] = await provider.listCollections(database, { name: viewOn });
            if (!source) {
                return "";
            }
            const collation = (source.options as { collation?: Record<string, unknown> } | undefined)?.collation;
            return collation
                ? ` "${viewOn}" uses ${JSON.stringify(this.toCollationInput(collation))}.`
                : ` "${viewOn}" has no collation (binary comparison).`;
        } catch {
            return "";
        }
    }
}
