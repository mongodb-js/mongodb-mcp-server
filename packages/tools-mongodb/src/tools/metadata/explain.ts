import {
    CollOperationArgs,
    connectionScopedArgsShape,
    MongoDBToolBase,
    type IMongoDBConfig,
} from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { ANY_ADDITIONAL_PROPERTIES, formatUntrustedData, ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import { z } from "zod";
import type { Document } from "mongodb";
import { AggregateArgs } from "../read/aggregate.js";
import { FindArgs } from "../read/find.js";
import { CountArgs } from "../read/count.js";
import { assertNoWriteStages } from "../../helpers/mqlGuards.js";

const verbosityEnum = z.enum(["queryPlanner", "queryPlannerExtended", "executionStats", "allPlansExecution"]);

const ExplainOutputSchema = {
    explainResult: z.record(z.string(), z.unknown()).meta(ANY_ADDITIONAL_PROPERTIES),
    method: z.enum(["aggregate", "find", "count"]),
    verbosity: verbosityEnum,
};

export type ExplainOutput = z.infer<z.ZodObject<typeof ExplainOutputSchema>>;

const ExplainArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    // Note: Although it is not required to wrap the discriminated union in
    // an array here because we only expect exactly one method to be
    // provided here, we unfortunately cannot use the discriminatedUnion as
    // is because Cursor is unable to construct payload for tool calls where
    // the input schema contains a discriminated union without such
    // wrapping. This is a workaround for enabling the tool calls on Cursor.
    method: z
        .array(
            z.discriminatedUnion("name", [
                z.object({
                    name: z.literal("aggregate"),
                    arguments: z.object(AggregateArgs),
                }),
                z.object({
                    name: z.literal("find"),
                    arguments: z.object(FindArgs),
                }),
                z.object({
                    name: z.literal("count"),
                    arguments: z.object(CountArgs),
                }),
            ])
        )
        .describe("The method and its arguments to run"),
    verbosity: verbosityEnum
        .optional()
        .default("queryPlanner")
        .describe(
            "The verbosity of the explain plan, defaults to queryPlanner. If the user wants to know how fast is a query in execution time, use executionStats. It supports all verbosities as defined in the MongoDB Driver."
        ),
});

export class ExplainTool extends MongoDBToolBase {
    static toolName = "explain";
    public description =
        "Returns statistics describing the execution of the winning plan chosen by the query optimizer for the evaluated method. Pipelines with $out or $merge stages are not accepted, because explain never writes.";

    public argsShape(): typeof ExplainArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(ExplainArgsShapeVariants);
    }
    public override outputSchema(): typeof ExplainOutputSchema {
        return ExplainOutputSchema;
    }

    static operationType: OperationType = "metadata";

    protected async execute(
        { connectionId, database, collection, method: methods, verbosity }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const { request } = context;
        const provider = await this.resolveConnection(connectionId);
        const operationOptions = await this.getOperationOptions(request, connectionId);
        const method = methods[0];

        if (!method) {
            throw new ToolArgumentValidationError(
                "No method provided. Expected one of the following: `aggregate`, `find`, or `count`"
            );
        }

        let result: Document;
        switch (method.name) {
            case "aggregate": {
                const { pipeline } = method.arguments;
                this.assertMqlIsAllowed(this.resolveConfig(context), pipeline);
                // Explain only reports a plan and never runs a write stage. Rejecting `$out` and `$merge`
                // keeps that unambiguous, instead of suggesting that explain can write to a collection.
                assertNoWriteStages(
                    pipeline,
                    "The explain tool does not accept pipelines with $out or $merge stages, because explain never writes. Remove the $out or $merge stage to see the query plan, or use the aggregate tool to run a pipeline that writes to a collection."
                );
                result = await provider
                    .aggregate(
                        database,
                        collection,
                        pipeline,
                        {
                            ...operationOptions,
                        },
                        {
                            // `{}` rather than `undefined`: the provider caches databases by
                            // JSON.stringify(dbOptions), so `undefined` can reuse a handle that carries the
                            // connection's write concern (which depends on the connection string), and the
                            // server rejects a write concern on an explain.
                            writeConcern: {},
                        }
                    )
                    .explain(verbosity);
                break;
            }
            case "find": {
                const { filter, ...rest } = method.arguments;
                this.assertMqlIsAllowed(this.resolveConfig(context), filter, rest.projection);
                result = await provider
                    .find(database, collection, filter, {
                        ...rest,
                        ...operationOptions,
                    })
                    .explain(verbosity);
                break;
            }
            case "count": {
                const { query } = method.arguments;
                this.assertMqlIsAllowed(this.resolveConfig(context), query);
                result = await provider.runCommandWithCheck(
                    database,
                    {
                        explain: {
                            count: collection,
                            query,
                        },
                        verbosity,
                    },
                    {
                        signal: request.signal,
                    }
                );
                break;
            }
        }

        return {
            content: formatUntrustedData(
                this.server.config,
                `Here is some information about the winning plan chosen by the query optimizer for running the given \`${method.name}\` operation on the requested namespace. The execution plan was run with the following verbosity: "${verbosity}". This information can be used to understand how the query was executed and to optimize the query performance.`,
                JSON.stringify({ database, collection, plan: result })
            ),
            structuredContent: {
                explainResult: result,
                method: method.name,
                verbosity,
            },
        };
    }
}
