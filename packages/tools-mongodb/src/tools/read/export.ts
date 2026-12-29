import { z } from "zod";
import { zSingleDiscriminatedUnion } from "../../args.js";
import { ObjectId } from "bson";
import type { AggregationCursor, FindCursor } from "mongodb";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { type ToolArgs, ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
    type OperationOptions,
    exportsRegistryOf,
} from "../../mongodbTool.js";
import { FindArgs } from "./find.js";
import { jsonExportFormat } from "../../common/exportsManager.js";
import { AggregateArgs, NestedAggregateArgs, AggregateTool } from "./aggregate.js";
import { EXPORT_TOOL_NAME } from "../../helpers/constants.js";
import { assertNoWriteStages } from "../../helpers/mqlGuards.js";

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function exportArgsShapeVariants(aggregateArgs: typeof NestedAggregateArgs) {
    return connectionScopedArgsShape({
        ...CollOperationArgs,
        exportTitle: z.string().describe("A short description to uniquely identify the export."),
        exportTarget: zSingleDiscriminatedUnion("name", [
            z.object({
                name: z.literal("find").describe("The literal name 'find' to represent a find cursor as target."),
                arguments: z
                    .object({
                        ...FindArgs,
                        limit: FindArgs.limit.removeDefault(),
                    })
                    .describe("The arguments for 'find' operation."),
            }),
            z.object({
                name: z
                    .literal("aggregate")
                    .describe("The literal name 'aggregate' to represent an aggregation cursor as target."),
                arguments: z.object(aggregateArgs).describe("The arguments for 'aggregate' operation."),
            }),
        ]).describe("The export target along with its arguments."),
        jsonExportFormat: jsonExportFormat
            .default("relaxed")
            .describe(
                [
                    "The format to be used when exporting collection data as EJSON with default being relaxed.",
                    'relaxed: A string format that emphasizes readability and interoperability at the expense of type preservation. That is, conversion from relaxed format to BSON can lose type information. This deviates from the Extended JSON specification in one way: 64-bit integers that a JavaScript number cannot represent exactly are written as {"$numberLong": "..."} instead of a plain integer.',
                    "canonical: A string format that emphasizes type preservation at the expense of readability and interoperability. That is, conversion from canonical to BSON will generally preserve type information except in certain specific cases.",
                ].join("\n")
            ),
    });
}

const ExportArgsShapeVariants = exportArgsShapeVariants(NestedAggregateArgs);
const ExportArgsShapeVariantsWithPipelineGuidance = exportArgsShapeVariants(AggregateArgs);

export class ExportTool extends MongoDBToolBase {
    static toolName = EXPORT_TOOL_NAME;
    public title = "Export Query Results";
    public description = "Export a query or aggregation results in the specified EJSON format.";
    public argsShape(): typeof ExportArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(
            this.isToolDisabledByName(AggregateTool.toolName)
                ? ExportArgsShapeVariantsWithPipelineGuidance
                : ExportArgsShapeVariants
        );
    }
    static operationType: OperationType = "read";

    protected async execute(
        {
            connectionId,
            database,
            collection,
            jsonExportFormat,
            exportTitle,
            exportTarget: target,
        }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<CallToolResult> {
        const provider = await this.resolveConnection(connectionId);
        const exportTarget = target[0];
        if (!exportTarget) {
            throw new ToolArgumentValidationError(
                "Export target not provided. Expected one of the following: `aggregate`, `find`"
            );
        }

        const exportTimeoutOptions = await this.getExportTimeoutOptions(context, connectionId);

        let cursor: FindCursor | AggregationCursor;
        if (exportTarget.name === "find") {
            const { filter, projection, sort, limit } = exportTarget.arguments;
            this.assertMqlIsAllowed(this.resolveConfig(context), filter, projection);
            cursor = provider.find(database, collection, filter ?? {}, {
                projection,
                sort,
                limit,
                promoteValues: false,
                bsonRegExp: true,
                ...exportTimeoutOptions,
            });
        } else {
            const { pipeline } = exportTarget.arguments;
            assertNoWriteStages(
                pipeline,
                "The export tool can not run pipelines with $out or $merge stages. Use the aggregate tool to run a pipeline that writes to a collection."
            );
            this.assertMqlIsAllowed(this.resolveConfig(context), pipeline);
            cursor = provider.aggregate(database, collection, pipeline, {
                promoteValues: false,
                bsonRegExp: true,
                allowDiskUse: true,
                ...exportTimeoutOptions,
            });
        }

        const exportName = `${new ObjectId().toString()}.json`;

        const { exportURI, exportPath } = await exportsRegistryOf(this.server).createJSONExport({
            input: cursor,
            exportName,
            exportTitle:
                exportTitle ||
                `Export for namespace ${database}.${collection} requested on ${new Date().toLocaleString()}`,
            jsonExportFormat,
        });
        const toolCallContent: CallToolResult["content"] = [
            // Not all the clients as of this commit understands how to
            // parse a resource_link so we provide a text result for them to
            // understand what to do with the result.
            {
                type: "text",
                text: `Data for namespace ${database}.${collection} is being exported and will be made available under resource URI - "${exportURI}".`,
            },
            {
                type: "resource_link",
                name: exportName,
                uri: exportURI,
                description: "Resource URI for fetching exported data once it is ready.",
                mimeType: "application/json",
            },
        ];

        // This special case is to make it easier to work with exported data for
        // clients that still cannot reference resources (Cursor).
        // More information here: https://jira.mongodb.org/browse/MCP-104
        if (this.isServerRunningLocally(this.server.config)) {
            toolCallContent.push({
                type: "text",
                text: `Optionally, when the export is finished, the exported data can also be accessed under path - "${exportPath}"`,
            });
        }

        return {
            content: toolCallContent,
        };
    }

    /**
     * The export cursor's time limit: `exportTimeoutMs` (when configured)
     * replacing the connection's time limit. A non-positive `exportTimeoutMs`
     * removes the limit.
     *
     * The request's abort signal is deliberately left out: the export keeps
     * streaming after this tool call has returned, and on the sessionless HTTP
     * path the request's signal fires as soon as the request ends, which would
     * cut every export short. The exports manager aborts exports itself (when
     * an owned scope is released, and on shutdown).
     */
    private async getExportTimeoutOptions(
        context: ToolExecutionContext<IMongoDBConfig>,
        connectionId: string
    ): Promise<OperationOptions> {
        const { maxTimeMS } = await this.getOperationOptions(context.request, connectionId);
        const { exportTimeoutMs } = this.resolveConfig(context);
        const exportMaxTimeMS = exportTimeoutMs ?? maxTimeMS;
        return exportMaxTimeMS !== undefined && exportMaxTimeMS > 0 ? { maxTimeMS: exportMaxTimeMS } : {};
    }

    private isServerRunningLocally(config: IMongoDBConfig): boolean {
        return config.transport === "stdio" || ["127.0.0.1", "localhost"].includes(config.httpHost);
    }
}
