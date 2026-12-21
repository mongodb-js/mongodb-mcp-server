import { z } from "zod";
import type { AggregationCursor } from "mongodb";
import { ANY_ARRAY_ITEMS, type InputRequiredResult } from "@mongodb-js/mcp-core";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import {
    connectionScopedArgsShape,
    DBOperationArgs,
    MongoDBToolBase,
    type IMongoDBConfig,
    type OperationOptions,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { type Document } from "bson";
import { ErrorCodes, MongoDBError } from "../../common/errors.js";
import { collectCursorUntilMaxBytesLimit } from "../../helpers/collectCursorUntilMaxBytes.js";
import { operationWithFallback } from "../../helpers/operationWithFallback.js";
import { getWriteStageTargets } from "../../helpers/mqlGuards.js";
import { ONE_MB, CURSOR_LIMITS_TO_LLM_TEXT, CURSOR_LIMIT_KEYS, type CursorLimitKey } from "../../helpers/constants.js";
import { LogId } from "@mongodb-js/mcp-core";
import { AnyAggregateStage, DB_AGGREGATE_STAGE_OPERATORS } from "../../mongodbSchemas.js";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";

const AggregateDBOutputSchema = {
    documents: z
        .array(z.unknown())
        .meta(ANY_ARRAY_ITEMS)
        .describe("The documents returned by the aggregation pipeline"),
    aggResultsCount: z
        .number()
        .optional()
        .describe("The total number of documents returned by the aggregation pipeline"),
    appliedLimits: z.array(CURSOR_LIMIT_KEYS).describe("The limits applied to the aggregation pipeline"),
};

const AggregateArgs = {
    pipeline: z
        .array(AnyAggregateStage)
        .min(1)
        .describe(
            `An array of aggregation stages to execute. The first stage must be a database-level aggregation stage (one of ${DB_AGGREGATE_STAGE_OPERATORS.map((op) => `\`${op}\``).join(", ")}). https://www.mongodb.com/docs/manual/reference/mql/aggregation-stages/#db.aggregate---stages`
        ),
};

const AggregateDBArgsShapeVariants = connectionScopedArgsShape({
    ...DBOperationArgs,
    ...AggregateArgs,
    responseBytesLimit: z
        .number()
        .optional()
        .default(ONE_MB)
        .describe(
            "The maximum number of bytes to return in the response. This value is capped by the server's configured maximum and cannot be exceeded."
        ),
});

export class AggregateDBTool extends MongoDBToolBase {
    static toolName = "aggregate-db";
    public title = "Run Database Aggregation";
    public description = "Run an aggregation against a MongoDB database";
    public argsShape(): typeof AggregateDBArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(AggregateDBArgsShapeVariants);
    }
    static operationType: OperationType = "read";

    public override outputSchema(): typeof AggregateDBOutputSchema {
        return AggregateDBOutputSchema;
    }

    protected async execute(
        { connectionId, database, pipeline, responseBytesLimit }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>> | InputRequiredResult> {
        const { request } = context;
        let aggregationCursor: AggregationCursor | undefined = undefined;
        try {
            const provider = await this.resolveConnection(connectionId);
            const operationOptions = await this.getOperationOptions(request, connectionId);
            this.assertOnlyUsesPermittedStages(this.resolveConfig(context), pipeline);

            let successMessage: string;
            let documents: unknown[];
            let aggResultsCount: number | undefined;
            let appliedLimits: CursorLimitKey[] = [];

            const writeStageTargets = getWriteStageTargets(pipeline, database);
            if (writeStageTargets.length > 0) {
                const writeConfirmation = this.confirmWriteStages(writeStageTargets, context);
                if (writeConfirmation) {
                    return writeConfirmation;
                }

                // This is a write pipeline, so special-case it and don't attempt to apply limits or caps
                aggregationCursor = provider.aggregateDb(database, pipeline, {
                    ...operationOptions,
                });

                documents = await aggregationCursor.toArray();
                successMessage = "The aggregation pipeline executed successfully.";
            } else {
                const cappedResultsPipeline = [...pipeline];
                if (this.server.config.maxDocumentsPerQuery > 0) {
                    cappedResultsPipeline.push({ $limit: this.server.config.maxDocumentsPerQuery });
                }
                aggregationCursor = provider.aggregateDb(database, cappedResultsPipeline, {
                    ...operationOptions,
                });

                const [totalDocuments, cursorResults] = await Promise.all([
                    this.countAggregationResultDocuments(this.server.config, {
                        provider,
                        database,
                        pipeline,
                        operationOptions,
                    }),
                    collectCursorUntilMaxBytesLimit({
                        cursor: aggregationCursor,
                        configuredMaxBytesPerQuery: this.server.config.maxBytesPerQuery,
                        toolResponseBytesLimit: responseBytesLimit,
                        abortSignal: request.signal,
                    }),
                ]);

                // If the total number of documents that the aggregation would've
                // resulted in would be greater than the configured
                // maxDocumentsPerQuery then we know for sure that the results were
                // capped.
                const aggregationResultsCappedByMaxDocumentsLimit =
                    this.server.config.maxDocumentsPerQuery > 0 &&
                    !!totalDocuments &&
                    totalDocuments > this.server.config.maxDocumentsPerQuery;

                documents = bsonToJson(cursorResults.documents);
                aggResultsCount = totalDocuments;
                appliedLimits = [
                    aggregationResultsCappedByMaxDocumentsLimit ? "config.maxDocumentsPerQuery" : undefined,
                    cursorResults.cappedBy,
                ].filter((limit): limit is CursorLimitKey => !!limit);
                successMessage = this.generateMessage({
                    aggResultsCount,
                    documents,
                    appliedLimits,
                });
            }

            return {
                content: formatUntrustedData(
                    this.server.config,
                    successMessage,
                    ...(documents.length > 0 ? [JSON.stringify(documents)] : [])
                ),
                structuredContent: {
                    documents,
                    ...(aggResultsCount !== undefined ? { aggResultsCount } : {}),
                    appliedLimits,
                },
            };
        } finally {
            if (aggregationCursor) {
                void this.safeCloseCursor(aggregationCursor);
            }
        }
    }

    private async safeCloseCursor(cursor: AggregationCursor<unknown>): Promise<void> {
        try {
            await cursor.close();
        } catch (error) {
            this.server.logger.warning({
                id: LogId.mongodbCursorCloseError,
                context: "aggregate-db tool",
                message: `Error when closing the cursor - ${error instanceof Error ? error.message : String(error)}`,
            });
        }
    }

    private assertOnlyUsesPermittedStages(config: IMongoDBConfig, pipeline: Record<string, unknown>[]): void {
        const firstStage = pipeline[0];
        if (!firstStage || !DB_AGGREGATE_STAGE_OPERATORS.some((op) => op in firstStage)) {
            throw new MongoDBError(
                ErrorCodes.InvalidPipeline,
                `The first stage of the pipeline must be a database-level aggregation stage (one of ${DB_AGGREGATE_STAGE_OPERATORS.join(", ")})`
            );
        }

        this.assertMqlIsAllowed(config, pipeline);
    }

    private async countAggregationResultDocuments(
        config: IMongoDBConfig,
        {
            provider,
            database,
            pipeline,
            operationOptions,
        }: {
            provider: NodeDriverServiceProvider;
            database: string;
            pipeline: Document[];
            operationOptions: OperationOptions;
        }
    ): Promise<number | undefined> {
        const resultsCountAggregation = [...pipeline, { $count: "totalDocuments" }];
        return await operationWithFallback(async (): Promise<number | undefined> => {
            const aggregationResults = await provider
                .aggregateDb(database, resultsCountAggregation, {
                    ...this.getCountPhaseTimeoutOptions(operationOptions, config.aggregationCountTimeoutMs),
                })
                .toArray();

            const documentWithCount: unknown = aggregationResults.length === 1 ? aggregationResults[0] : undefined;
            // Past int32 the server sends the count as int64, which arrives as a
            // `Long` and fails a bare `typeof === "number"` check. Reporting 0 for
            // the largest collections is worse than reporting nothing, so an
            // unusable value becomes `undefined` — an indeterminable count.
            // A missing count document still means an empty result. MCP-534.
            const totalDocuments =
                documentWithCount && typeof documentWithCount === "object" && "totalDocuments" in documentWithCount
                    ? bsonToNumber(documentWithCount.totalDocuments)
                    : 0;

            return totalDocuments;
        }, undefined);
    }

    private generateMessage({
        aggResultsCount,
        documents,
        appliedLimits,
    }: {
        aggResultsCount: number | undefined;
        documents: unknown[];
        appliedLimits: CursorLimitKey[];
    }): string {
        let message = `The aggregation resulted in ${aggResultsCount === undefined ? "indeterminable number of" : aggResultsCount} documents.`;

        // If we applied a limit or the count is different from the aggregation result count,
        // communicate what is the actual number of returned documents
        if (documents.length !== aggResultsCount || appliedLimits.length) {
            message += ` Returning ${documents.length} documents`;
            if (appliedLimits.length) {
                message += ` while respecting the applied limits of ${appliedLimits
                    .map((limit) => CURSOR_LIMITS_TO_LLM_TEXT[limit])
                    .join(", ")}`;
            }

            message += ".";
        }

        return message;
    }
}
