import { findNamespace } from "../../helpers/viewDefinition.js";
import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { ANY_ADDITIONAL_PROPERTIES, formatUntrustedData, LogId } from "@mongodb-js/mcp-core";
import { z } from "zod";
import { MUST_BE_FIRST_STAGE_ERROR_CODE } from "../../helpers/constants.js";
import { isUnauthorizedError } from "../../helpers/isUnauthorizedError.js";
import { bsonToJson } from "../../helpers/bsonToJson.js";
import { Long } from "bson";
import type { CallToolResult } from "@mongodb-js/mcp-types";

const CollectionIndexesOutputSchema = {
    classicIndexes: z.array(
        z.object({
            name: z.string(),
            key: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES),
            unique: z.boolean().optional(),
            sparse: z.boolean().optional(),
            hidden: z.boolean().optional(),
            expireAfterSeconds: z.number().optional(),
            partialFilterExpression: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES).optional(),
            collation: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES).optional(),
            wildcardProjection: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES).optional(),
        })
    ),
    searchIndexes: z.array(
        z.object({
            name: z.string(),
            type: z.string(),
            status: z.string(),
            queryable: z.boolean(),
            latestDefinition: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES),
        })
    ),
    classicIndexesCount: z.number(),
    searchIndexesCount: z.number(),
    viewOn: z
        .string()
        .optional()
        .describe(
            "Only set when the namespace is a view: the source collection or view. Views have no classic indexes of their own, so classicIndexes is empty; queries on the view use the indexes of this source."
        ),
    note: z.string().optional().describe("Only set for views: explains why classicIndexes is empty"),
};

export type CollectionIndexesOutput = z.infer<z.ZodObject<typeof CollectionIndexesOutputSchema>>;

type SearchIndexStatus = CollectionIndexesOutput["searchIndexes"][number];
type IndexStatus = CollectionIndexesOutput["classicIndexes"][number];

// The service provider reads with `promoteLongs: false`, so int64 values arrive as `Long`.
function unwrapLong(value: unknown): unknown {
    return Long.isLong(value) ? value.toNumber() : value;
}

const CollectionIndexesArgsShapeVariants = connectionScopedArgsShape(CollOperationArgs);

export class CollectionIndexesTool extends MongoDBToolBase {
    static toolName = "collection-indexes";
    public title = "List Collection Indexes";
    public description = "Describe the indexes for a collection or view";
    public argsShape(): typeof CollectionIndexesArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(CollectionIndexesArgsShapeVariants);
    }
    public override outputSchema(): typeof CollectionIndexesOutputSchema {
        return CollectionIndexesOutputSchema;
    }
    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId, database, collection }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        // Views have no classic indexes and getIndexes fails on them with CommandNotSupportedOnView. That
        // would hide the view's search indexes, so the failure is taken to mean the target is a view.
        let isView = false;
        const operationOptions = await this.getOperationOptions(request, connectionId);
        let searchIndexesError: string | undefined;
        // On MongoDB 8.0, $listSearchIndexes is refused on a view that has stages of its own. Whether this
        // is that case is only known once the classic lookup has shown the target to be a view.
        let firstStageError: Error | undefined;
        const [classicIndexes, searchIndexes] = await Promise.all([
            (async (): Promise<IndexStatus[]> => {
                try {
                    const indexes = await provider.getIndexes(database, collection, operationOptions);
                    return this.extractClassicIndexDetails(indexes);
                } catch (error) {
                    if (CollectionIndexesTool.isCommandNotSupportedOnView(error)) {
                        isView = true;
                        return [];
                    }
                    throw error;
                }
            })(),
            (async (): Promise<SearchIndexStatus[]> => {
                if (!(await this.isSearchSupported(connectionId))) return [];
                try {
                    const searchIndexDefinitions = await provider.getSearchIndexes(
                        database,
                        collection,
                        undefined,
                        operationOptions
                    );
                    return this.extractSearchIndexDetails(searchIndexDefinitions);
                } catch (error) {
                    if (CollectionIndexesTool.isFirstStageError(error)) {
                        firstStageError = error;
                        return [];
                    }
                    // A role can grant listIndexes without listSearchIndexes; keep the classic indexes then.
                    if (!isUnauthorizedError(error)) {
                        throw error;
                    }
                    searchIndexesError = error instanceof Error ? error.message : String(error);
                    this.server.logger.debug({
                        id: LogId.mongodbGetSearchIndexesFailure,
                        context: "collection-indexes tool",
                        message: `Not authorized to list search indexes, returning classic indexes only: ${searchIndexesError}`,
                    });
                    return [];
                }
            })(),
        ]);

        // Only a view can make $listSearchIndexes complain about its position in the pipeline.
        if (firstStageError && !isView) {
            throw firstStageError;
        }

        let viewOn: string | undefined;
        let note: string | undefined;
        if (isView) {
            const info = await findNamespace(provider, { database, name: collection, options: operationOptions });
            operationOptions.signal?.throwIfAborted();
            viewOn = info?.viewOn;
            note = `"${collection}" is a view: views have no classic indexes of their own.${viewOn ? ` Queries use the indexes of the source "${viewOn}".` : ""}`;
        }

        return {
            content: [
                ...(note
                    ? // viewOn is read from the database, so it goes in the untrusted block.
                      formatUntrustedData(
                          this.server.config,
                          `"${collection}" is a view: views have no classic indexes of their own.${viewOn ? " Queries use the indexes of its source, given below:" : ""}`,
                          ...(viewOn ? [JSON.stringify({ viewOn })] : [])
                      )
                    : formatUntrustedData(
                          this.server.config,
                          `Found ${classicIndexes.length} classic indexes in the requested collection:`,
                          JSON.stringify(classicIndexes)
                      )),
                ...(searchIndexesError !== undefined
                    ? [
                          {
                              type: "text" as const,
                              text: `Only classic indexes are shown: search indexes could not be listed because the current user lacks the listSearchIndexes privilege on the collection: ${searchIndexesError}`,
                          },
                      ]
                    : []),
                ...(firstStageError !== undefined
                    ? formatUntrustedData(
                          this.server.config,
                          "Search indexes of this view could not be listed: before MongoDB 8.1, $listSearchIndexes cannot run against a view that has stages of its own. The server said:",
                          firstStageError.message
                      )
                    : []),
                ...(searchIndexes.length > 0
                    ? formatUntrustedData(
                          this.server.config,
                          `Found ${searchIndexes.length} search and vector search indexes in the requested collection:`,
                          JSON.stringify(searchIndexes)
                      )
                    : []),
            ],
            structuredContent: {
                classicIndexes,
                searchIndexes,
                classicIndexesCount: classicIndexes.length,
                searchIndexesCount: searchIndexes.length,
                ...(note ? { note, ...(viewOn ? { viewOn } : {}) } : {}),
            },
        };
    }

    private static isFirstStageError(error: unknown): error is Error {
        return error instanceof Error && (error as { code?: unknown }).code === MUST_BE_FIRST_STAGE_ERROR_CODE;
    }

    private static isCommandNotSupportedOnView(error: unknown): boolean {
        return error instanceof Error && (error as { codeName?: unknown }).codeName === "CommandNotSupportedOnView";
    }

    protected async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        if (error instanceof Error && "codeName" in error && error.codeName === "NamespaceNotFound") {
            return {
                content: [
                    {
                        text: "The indexes for the requested namespace cannot be determined because the collection does not exist.",
                        type: "text",
                    },
                ],
                isError: true,
            };
        }

        return super.handleError(error, args);
    }

    /**
     * Keeps the general index options and drops internal and type-specific fields, like `v` and
     * text index weights, which are mostly noise for the agent.
     **/
    protected extractClassicIndexDetails(indexes: Record<string, unknown>[]): IndexStatus[] {
        return indexes.map((index) => {
            const details: IndexStatus = {
                name: index["name"] as string,
                key: index["key"] as Record<string, unknown>,
            };
            // Legacy index specs can store these flags as numbers, e.g. `sparse: 1`.
            for (const flag of ["unique", "sparse", "hidden"] as const) {
                if (index[flag] !== undefined) {
                    details[flag] = Boolean(unwrapLong(index[flag]));
                }
            }
            const expireAfterSeconds = unwrapLong(index["expireAfterSeconds"]);
            if (typeof expireAfterSeconds === "number" && Number.isFinite(expireAfterSeconds)) {
                details.expireAfterSeconds = expireAfterSeconds;
            }
            for (const option of ["partialFilterExpression", "collation", "wildcardProjection"] as const) {
                if (index[option] !== undefined) {
                    details[option] = bsonToJson(index[option] as Record<string, unknown>);
                }
            }
            return details;
        });
    }

    /**
     * Atlas Search index status contains a lot of information that is not relevant for the agent at this stage.
     * Like for example, the status on each of the dedicated nodes. We only care about the main status, if it's
     * queryable and the index name. We are also picking the index definition as it can be used by the agent to
     * understand which fields are available for searching.
     **/
    protected extractSearchIndexDetails(indexes: Record<string, unknown>[]): SearchIndexStatus[] {
        return indexes.map((index) => ({
            name: (index["name"] ?? "default") as string,
            type: CollectionIndexesTool.resolveIndexType(index),
            status: (index["status"] ?? "UNKNOWN") as string,
            queryable: (index["queryable"] ?? false) as boolean,
            latestDefinition: (index["latestDefinition"] ?? {}) as Record<string, unknown>,
        }));
    }

    /**
     * Resolves the search index type from the index document, falling back to
     * definition structure inference when the server doesn't provide a top-level
     * `type` field.
     */
    private static resolveIndexType(index: Record<string, unknown>): string {
        // Direct type from server response.
        // TODO: This is undocumented and is not always present, should be removed in the future.
        const serverType = index["type"];
        if (serverType && typeof serverType === "string") {
            return serverType;
        }

        const definition = (index["latestDefinition"] ?? {}) as Record<string, unknown>;
        const defType = definition["type"];
        if (defType && typeof defType === "string") {
            return defType;
        }

        // Vector search uses a `fields` array, Atlas search uses `mappings`
        const fields = definition["fields"];
        if (Array.isArray(fields)) {
            return "vectorSearch";
        }

        if (definition["mappings"] !== undefined && definition["mappings"] !== null) {
            return "search";
        }

        return "UNKNOWN";
    }
}
