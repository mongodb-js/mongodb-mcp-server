import { z } from "zod";
import type { AggregationCursor } from "mongodb";
import { ANY_ARRAY_ITEMS, type InputRequiredResult } from "@mongodb-js/mcp-core";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
    type OperationOptions,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { CallToolResult, OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { checkIndexUsage } from "../../helpers/indexCheck.js";
import { type Document } from "bson";
import { ErrorCodes, MongoDBError } from "../../common/errors.js";
import { collectCursorUntilMaxBytesLimit } from "../../helpers/collectCursorUntilMaxBytes.js";
import { operationWithFallback } from "../../helpers/operationWithFallback.js";
import { LogId } from "@mongodb-js/mcp-core";
import {
    ONE_MB,
    CURSOR_LIMITS_TO_LLM_TEXT,
    CURSOR_LIMIT_KEYS,
    MUST_BE_FIRST_STAGE_ERROR_CODE,
    type CursorLimitKey,
} from "../../helpers/constants.js";
import { AnyAggregateStage, VectorSearchStage } from "../../mongodbSchemas.js";
import {
    assertVectorSearchFilterFieldsAreIndexed,
    type SearchIndex,
} from "../../helpers/assertVectorSearchFilterFieldsAreIndexed.js";
import { getWriteStageTargets } from "../../helpers/mqlGuards.js";
import { bsonToJson } from "../../helpers/bsonToJson.js";

const SEARCH_STAGES = ["$search", "$searchMeta", "$vectorSearch", "$listSearchIndexes"];

export const pipelineDescriptionWithVectorSearch = `\
An array of aggregation stages to execute.

If the user has asked for a vector search, \`$vectorSearch\` **MUST** be the first stage
of the pipeline (or the first stage of a \`$unionWith\` sub-pipeline only when explicitly
combining unrelated result sets — for hybrid full-text + vector search, use \`$rankFusion\`
or \`$scoreFusion\` instead, see below).

If the user has asked for lexical/Atlas search, use \`$search\` instead of \`$text\`.
### Usage Rules for \`$vectorSearch\`
- **Index Type Detection:**
  Use the collection-indexes tool to determine if the target field has a classic vector index (type: 'vector') or an auto-embed index (type: 'autoEmbed').
- **Classic Vector Search (type: 'vector'):**
  Use 'queryVector' with embeddings as an array of numbers.
- **Auto-Embed Vector Search (type: 'autoEmbed'):**
  Use 'query' - MongoDB automatically generates embeddings at query time. Do NOT use 'queryVector' or 'embeddingParameters' for auto-embed indexes.
- **Unset embeddings:**
  Unless the user explicitly requests the embeddings, add an \`$unset\` stage **at the end of the pipeline** to remove the embedding field and avoid context limits. **The $unset stage in this situation is mandatory**.
- **Pre-filtering:**
  If the user requests additional filtering, include filters in \`$vectorSearch.filter\` only for pre-filter fields in the vector index.
  NEVER include fields in $vectorSearch.filter that are not part of the vector index.
- **Post-filtering:**
  For all remaining filters, add a $match stage after $vectorSearch.
- If unsure which fields are filterable, use the collection-indexes tool to determine valid prefilter fields.
- If no requested filters are valid prefilters, omit the filter key from $vectorSearch.

### Usage Rules for \`$search\`
- Include the index name, unless you know for a fact there's a default index. If unsure, use the collection-indexes tool to determine the index name.
- The \`$search\` stage supports multiple operators, such as 'autocomplete', 'text', 'geoWithin', and others. Choose the appropriate operator based on the user's query. If unsure of the exact syntax, consult the MongoDB Atlas Search documentation, which can be found here: https://www.mongodb.com/docs/atlas/atlas-search/operators-and-collectors/

### Usage Rules for \`$rankFusion\` and \`$scoreFusion\` (Hybrid Search)
Use these stages when the user wants to combine full-text (\`$search\`) and vector
(\`$vectorSearch\`) retrieval into a single fused result set. **Prefer native
fusion over a \`$unionWith\` + \`$group\` workaround** — the workaround averages
incompatible score scales and produces wrong rankings.

**Which stage to use:**
- \`$rankFusion\` (MongoDB 8.0+) — Reciprocal Rank Fusion. The recommended default.
  Normalizes scores across incompatible scales automatically. No score tuning needed.
- \`$scoreFusion\` (MongoDB 8.2+) — Score-based fusion. Use when the user needs explicit
  per-pipeline weights, score normalisation (sigmoid / minMaxScaler), or a custom
  combination expression.

**Construction rules:**
- \`$rankFusion\` / \`$scoreFusion\` MUST be the first stage of the top-level pipeline.
- Sub-pipelines go inside \`input.pipelines\` as a named map (not an array). Each name
  must be non-empty, must not start with \`$\`, and must not contain \`.\` or null bytes.
- Allowed stages inside sub-pipelines: \`$search\`, \`$vectorSearch\`, \`$match\`, \`$sort\`,
  \`$geoNear\`, \`$skip\`, \`$limit\`. \`$project\` and \`$unset\` are NOT allowed inside sub-pipelines.
- Do field shaping (\`$project\` / \`$unset\`) only AFTER the fusion stage, at the root.
- Both a vectorSearch (or autoEmbed) index AND a search (lexical) index must exist on
  the collection. Use the collection-indexes tool to confirm both before running a hybrid query.
- Add a \`$limit\` stage after the fusion stage to cap the final result set.
- Add \`$unset\` at the end to remove embedding fields and avoid context bloat.

### Usage Rules for \`$rerank\` (Native Reranking)
Use this stage when the user wants to reorder a set of candidate documents using a cross-encoder reranker model.

**Construction rules:**
- \`$rerank\` can be any stage in the pipeline on an Atlas cluster running MongoDB 8.3 or higher.
- It is recommended to use \`$rerank\` after a sorted pipeline, e.g. \`$search\`, \`$vectorSearch\`, \`$rankFusion\`, \`$scoreFusion\`, or [\`$match\`, \`$sort\`].
- $rerank must be enabled via the Native Reranking Project Setting
- Set \`numDocsToRerank\` as the number of documents passed into \`$rerank\`. This will also limit the number of documents returned by \`$rerank\`
- Set \`path\` as a field name or an array of field names that exist in all documents. Use \`$match\` or \`$set\` before \`$rerank\` to validate no fields are missing.
- Add \`$addFields\` after \`$rerank\` to retrieve the reranker score.

**\`$rerank\` example (recommended default):**
\`\`\`javascript
[
  {
    $match: {
      description: { $exists: true },
      name: { $exists: true }
    }
  },
  {
    $sort: {
      lastUpdated: -1
    }
  },
  {
    $rerank: {
      query: {
        text: "query text including instructions"
      },
      model: "rerank-2.5",
      numDocsToRerank: 100,
      path: ["description", "name"]
    }
  },
  {
    $addFields: {
      rerankScore: { $meta: "score" }
    }
  }
]
\`\`\`
`;

const AggregateOutputSchema = {
    documents: z
        .array(z.unknown())
        .meta(ANY_ARRAY_ITEMS)
        .describe("The documents returned by the aggregation pipeline"),
    count: z
        .number()
        .or(z.literal("indeterminate"))
        .describe("The total number of documents returned by the aggregation pipeline"),
    appliedLimits: z.array(CURSOR_LIMIT_KEYS).describe("The limits applied to the aggregation pipeline"),
};

const AggregatePipeline = z.array(z.union([VectorSearchStage, AnyAggregateStage]));

export const AggregateArgs = {
    pipeline: AggregatePipeline.describe(pipelineDescriptionWithVectorSearch),
};

/**
 * Same validation as {@link AggregateArgs}, but with a short `pipeline` description that
 * refers to the `aggregate` tool, for tools that embed an aggregation as a nested argument.
 *
 * Such tools use {@link AggregateArgs} instead when `disabledTools` lists the `aggregate`
 * tool by name, so the guidance stays available. The by-name check is enough: these tools
 * share the `aggregate` tool's category and operation type, so any other setting that
 * disables `aggregate` disables them too. It reads the config rather than the registered
 * tools because tools register in order, and `aggregate` may not be registered yet when
 * another tool computes its arguments.
 */
export const NestedAggregateArgs = {
    pipeline: AggregatePipeline.describe(
        "An array of aggregation stages to execute. The same stages and usage rules apply as for the `pipeline` argument of the `aggregate` tool (e.g. for `$vectorSearch`, `$search`, `$rankFusion`/`$scoreFusion` and `$rerank`)."
    ),
};

const AggregateArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    ...AggregateArgs,
    responseBytesLimit: z
        .number()
        .optional()
        .default(ONE_MB)
        .describe(
            "The maximum number of bytes to return in the response. This value is capped by the server's configured maximum and cannot be exceeded."
        ),
});

export class AggregateTool extends MongoDBToolBase {
    static toolName = "aggregate";
    public title = "Run Aggregation";
    public description = "Run an aggregation against a MongoDB collection";
    public argsShape(): typeof AggregateArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(AggregateArgsShapeVariants);
    }
    static operationType: OperationType = "read";

    public override outputSchema(): typeof AggregateOutputSchema {
        return AggregateOutputSchema;
    }

    protected async execute(
        {
            connectionId,
            database,
            collection,
            pipeline,
            responseBytesLimit,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>> | InputRequiredResult> {
        const { request } = context;
        let aggregationCursor: AggregationCursor | undefined = undefined;
        try {
            const provider = await this.resolveConnection(connectionId);
            const operationOptions = await this.getOperationOptions(request, connectionId);
            const isSearchSupported = await this.isSearchSupported(connectionId);
            this.assertOnlyUsesPermittedStages({ config: this.resolveConfig(context), isSearchSupported, pipeline });
            if (isSearchSupported) {
                let searchIndexes: SearchIndex[] | undefined;
                try {
                    searchIndexes = (await provider.getSearchIndexes(
                        database,
                        collection,
                        undefined,
                        operationOptions
                    )) as SearchIndex[];
                } catch (error) {
                    this.server.logger.debug({
                        id: LogId.mongodbGetSearchIndexesFailure,
                        context: "aggregate tool",
                        message: `Failed to fetch search indexes for pre-filter validation, skipping check: ${error instanceof Error ? error.message : String(error)}`,
                    });
                }
                if (searchIndexes !== undefined) {
                    assertVectorSearchFilterFieldsAreIndexed({
                        searchIndexes,
                        pipeline,
                        logger: this.server.logger,
                    });
                }
            }

            // Check if aggregate operation uses an index if enabled
            if (this.server.config.indexCheck) {
                const [usesVectorSearchIndex, indexName] = await this.isVectorSearchIndexUsed(
                    { isSearchSupported, provider, operationOptions },
                    {
                        database,
                        collection,
                        pipeline,
                    }
                );
                switch (usesVectorSearchIndex) {
                    case "not-vector-search-query":
                        await checkIndexUsage({
                            database,
                            collection,
                            operation: "aggregate",
                            explainCallback: async () => {
                                return provider
                                    .aggregate(
                                        database,
                                        collection,
                                        pipeline,
                                        {
                                            ...operationOptions,
                                        },
                                        { writeConcern: undefined }
                                    )
                                    .explain("queryPlanner");
                            },
                            logger: this.server.logger,
                        });
                        break;
                    case "non-existent-index":
                        throw new MongoDBError(
                            ErrorCodes.AtlasVectorSearchIndexNotFound,
                            `Could not find an index with name "${indexName}" in namespace "${database}.${collection}".`
                        );
                    case "valid-index":
                        // nothing to do, everything is correct so ready to run the query
                        break;
                }
            }

            let successMessage: string;
            let documents: unknown[];
            let count: number | undefined;
            let appliedLimits: CursorLimitKey[] = [];

            const writeStageTargets = getWriteStageTargets(pipeline, database);
            if (writeStageTargets.length > 0) {
                const writeConfirmation = this.confirmWriteStages(writeStageTargets, context);
                if (writeConfirmation) {
                    return writeConfirmation;
                }

                // This is a write pipeline, so special-case it and don't attempt to apply limits or caps
                aggregationCursor = provider.aggregate(database, collection, pipeline, {
                    ...operationOptions,
                });

                documents = await aggregationCursor.toArray();
                successMessage = "The aggregation pipeline executed successfully.";
            } else {
                const cappedResultsPipeline: Document[] = [...pipeline];
                if (this.server.config.maxDocumentsPerQuery > 0) {
                    cappedResultsPipeline.push({ $limit: this.server.config.maxDocumentsPerQuery });
                }
                aggregationCursor = provider.aggregate(database, collection, cappedResultsPipeline, {
                    ...operationOptions,
                });

                const [totalDocuments, cursorResults] = await Promise.all([
                    this.countAggregationResultDocuments(this.server.config, {
                        provider,
                        database,
                        collection,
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

                documents = cursorResults.documents;
                count = totalDocuments;
                appliedLimits = [
                    aggregationResultsCappedByMaxDocumentsLimit ? "config.maxDocumentsPerQuery" : undefined,
                    cursorResults.cappedBy,
                ].filter((limit): limit is CursorLimitKey => !!limit);
                successMessage = this.generateMessage({
                    count,
                    documents,
                    appliedLimits,
                });
            }

            documents = bsonToJson(documents);

            return {
                content: formatUntrustedData(
                    this.server.config,
                    successMessage,
                    ...(documents.length > 0 ? [JSON.stringify(documents)] : [])
                ),
                structuredContent: {
                    documents,
                    count: count ?? "indeterminate",
                    appliedLimits,
                },
            };
        } finally {
            if (aggregationCursor) {
                void this.safeCloseCursor(aggregationCursor);
            }
        }
    }

    /**
     * MongoDB 8.0 adds a view's pipeline in front of the user's pipeline, so $search, $searchMeta,
     * $vectorSearch and $listSearchIndexes are no longer the first stage and fail with "<stage> is only
     * valid as the first stage in a pipeline" (seen on 8.0.41). 8.1+ runs them on views. The server
     * error is returned unchanged; a note is added when the target is a view and the server is older than 8.1,
     * as on 8.1+ the same error has another cause (e.g. a second search stage).
     */
    protected override async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        if (!AggregateTool.isSearchStageFirstStageError(error, args.pipeline)) {
            return super.handleError(error, args);
        }

        // Any failure of a lookup means no note.
        const [result, info, olderThan81] = await Promise.all([
            super.handleError(error, args),
            this.findNamespaceForError(args.connectionId, { database: args.database, name: args.collection }),
            this.isServerOlderThan81(args.connectionId),
        ]);
        if (info?.type !== "view" || !olderThan81) {
            return result;
        }

        return {
            ...result,
            content: [
                ...result.content,
                ...formatUntrustedData(
                    this.server.config,
                    `The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view that has stages of its own; on MongoDB 8.1+ they can.${info.viewOn ? " The view's source is given below." : ""}`,
                    ...(info.viewOn ? [JSON.stringify({ view: args.collection, viewOn: info.viewOn })] : [])
                ),
            ],
        };
    }

    /**
     * Best-effort version check for an error handler. False when the version cannot be read. An error handler has
     * no request, so only the time limit applies (as for a write), not the abort signal.
     */
    private async isServerOlderThan81(connectionId: string): Promise<boolean> {
        try {
            const provider = await this.resolveConnection(connectionId);
            const timeLimit = await this.getWriteOperationOptions(connectionId);
            const buildInfo = await provider.runCommand("admin", this.withTimeLimit({ buildInfo: 1 }, timeLimit));
            const versionArray = buildInfo["versionArray"] as unknown;
            const [major, minor] = Array.isArray(versionArray) ? (versionArray as unknown[]) : [];
            if (typeof major !== "number" || typeof minor !== "number") {
                return false;
            }
            return major < 8 || (major === 8 && minor < 1);
        } catch {
            return false;
        }
    }

    /**
     * Whether the user's first stage is a search stage and the server reported a stage that must be first
     * (error code 40602).
     */
    private static isSearchStageFirstStageError(error: unknown, pipeline: Record<string, unknown>[]): boolean {
        if ((error as { code?: unknown } | null)?.code !== MUST_BE_FIRST_STAGE_ERROR_CODE) {
            return false;
        }
        const first = pipeline[0] ? Object.keys(pipeline[0])[0] : undefined;
        return first !== undefined && SEARCH_STAGES.includes(first);
    }

    private async safeCloseCursor(cursor: AggregationCursor<unknown>): Promise<void> {
        try {
            await cursor.close();
        } catch (error) {
            this.server.logger.warning({
                id: LogId.mongodbCursorCloseError,
                context: "aggregate tool",
                message: `Error when closing the cursor - ${error instanceof Error ? error.message : String(error)}`,
            });
        }
    }

    private assertOnlyUsesPermittedStages({
        config,
        isSearchSupported,
        pipeline,
    }: {
        config: IMongoDBConfig;
        isSearchSupported: boolean;
        pipeline: Record<string, unknown>[];
    }): void {
        this.assertMqlIsAllowed(config, pipeline);

        for (const stage of pipeline) {
            // This ensure that you can't use $search if the cluster does not support MongoDB Search
            // either in Atlas or in a local cluster.
            if (this.isSearchStage(stage) && !isSearchSupported) {
                throw new MongoDBError(
                    ErrorCodes.AtlasSearchNotSupported,
                    "Atlas Search is not supported in this cluster."
                );
            }
        }
    }

    private async countAggregationResultDocuments(
        config: IMongoDBConfig,
        {
            provider,
            database,
            collection,
            pipeline,
            operationOptions,
        }: {
            provider: NodeDriverServiceProvider;
            database: string;
            collection: string;
            pipeline: Document[];
            operationOptions: OperationOptions;
        }
    ): Promise<number | undefined> {
        const resultsCountAggregation = [...pipeline, { $count: "totalDocuments" }];
        return await operationWithFallback(async (): Promise<number | undefined> => {
            const aggregationResults = await provider
                .aggregate(database, collection, resultsCountAggregation, {
                    ...this.getCountPhaseTimeoutOptions(operationOptions, config.aggregationCountTimeoutMs),
                })
                .toArray();

            const documentWithCount: unknown = aggregationResults.length === 1 ? aggregationResults[0] : undefined;
            const totalDocuments =
                documentWithCount &&
                typeof documentWithCount === "object" &&
                "totalDocuments" in documentWithCount &&
                typeof documentWithCount.totalDocuments === "number"
                    ? documentWithCount.totalDocuments
                    : 0;

            return totalDocuments;
        }, undefined);
    }

    private async isVectorSearchIndexUsed(
        {
            isSearchSupported,
            provider,
            operationOptions,
        }: { isSearchSupported: boolean; provider: NodeDriverServiceProvider; operationOptions: OperationOptions },
        {
            database,
            collection,
            pipeline,
        }: {
            database: string;
            collection: string;
            pipeline: Document[];
        }
    ): Promise<["valid-index" | "non-existent-index" | "not-vector-search-query", string?]> {
        // check if the pipeline contains a $vectorSearch stage
        let usesVectorSearch = false;
        let indexName: string = "default";

        for (const stage of pipeline) {
            if ("$vectorSearch" in stage) {
                const { $vectorSearch: vectorSearchStage } = stage as z.infer<typeof VectorSearchStage>;
                usesVectorSearch = true;
                indexName = vectorSearchStage.index;
                break;
            }
        }

        if (!usesVectorSearch) {
            return ["not-vector-search-query"];
        }

        let indexExists = false;
        if (isSearchSupported) {
            try {
                const indexes = await provider.getSearchIndexes(database, collection, indexName, operationOptions);
                indexExists = indexes.length >= 1;
            } catch (error) {
                this.server.logger.debug({
                    id: LogId.mongodbGetSearchIndexesFailure,
                    context: "aggregate tool",
                    message: `Failed to fetch search indexes for vector search index check, skipping check: ${error instanceof Error ? error.message : String(error)}`,
                });
                return ["valid-index", indexName];
            }
        }

        return [indexExists ? "valid-index" : "non-existent-index", indexName];
    }

    private generateMessage({
        count,
        documents,
        appliedLimits,
    }: {
        count: number | undefined;
        documents: unknown[];
        appliedLimits: CursorLimitKey[];
    }): string {
        let message = `The aggregation resulted in ${count === undefined ? "indeterminable number of" : count} documents.`;

        // If we applied a limit or the count is different from the aggregation result count,
        // communicate what is the actual number of returned documents
        if (documents.length !== count || appliedLimits.length) {
            message += ` Returning ${documents.length} documents`;
            if (appliedLimits.length) {
                message += ` while respecting the applied limits of ${appliedLimits
                    .map((limit) => CURSOR_LIMITS_TO_LLM_TEXT[limit])
                    .join(", ")}`;
                if (this.isExportToolAvailable) {
                    message += `. If the entire aggregation result is required, use the "export" tool to retrieve the full result set`;
                }
            }

            message += ".";
        }

        return message;
    }

    private isSearchStage(stage: Record<string, unknown>): boolean {
        return "$vectorSearch" in stage || "$search" in stage || "$searchMeta" in stage;
    }
}
