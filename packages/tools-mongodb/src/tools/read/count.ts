import { CollOperationArgs, connectionScopedArgsShape, MongoDBToolBase } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import type { IMongoDBConfig } from "../../mongodbTool.js";
import { checkIndexUsage } from "../../helpers/indexCheck.js";
import { zEJSON } from "../../args.js";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";
import { z } from "zod";

export const CountArgs = {
    query: zEJSON()
        .optional()
        .describe(
            "A filter/query parameter. Allows users to filter the documents to count. Matches the syntax of the filter argument of db.collection.count()."
        ),
};

const CountOutputSchema = {
    count: z.number().describe("The number of documents in the collection"),
};

const CountArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    ...CountArgs,
});

export class CountTool extends MongoDBToolBase {
    static toolName = "count";
    public title = "Count Documents";
    public description =
        "Gets the number of documents in a MongoDB collection using db.collection.count() and query as an optional filter parameter";
    public argsShape(): typeof CountArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(CountArgsShapeVariants);
    }

    static operationType: OperationType = "read";

    public override outputSchema(): typeof CountOutputSchema {
        return CountOutputSchema;
    }

    protected async execute(
        { connectionId, database, collection, query }: ToolArgs<ReturnType<typeof this.argsShape>>,
        context: ToolExecutionContext<IMongoDBConfig>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const { request } = context;
        const provider = await this.resolveConnection(connectionId);
        const operationOptions = await this.getOperationOptions(request, connectionId);

        this.assertMqlIsAllowed(this.resolveConfig(context), query);

        // Check if count operation uses an index if enabled
        if (this.server.config.indexCheck) {
            await checkIndexUsage({
                database,
                collection,
                operation: "count",
                explainCallback: async () => {
                    return provider.runCommandWithCheck(
                        database,
                        this.withTimeLimit(
                            { explain: { count: collection, query }, verbosity: "queryPlanner" },
                            operationOptions
                        ),
                        { signal: operationOptions.signal }
                    );
                },
                logger: this.server.logger,
            });
        }

        // `countDocuments` runs a `$sum` aggregation and returns the server's
        // value unconverted, so past int32 it is a `Long` — which the `z.number()`
        // output schema rejects. Reaching the `?? 0` would need over 2^53
        // documents. MCP-534.
        const rawCount = await provider.countDocuments(database, collection, query, {
            ...operationOptions,
        });
        const count = bsonToNumber(rawCount) ?? 0;

        return {
            content: [
                {
                    text: `Found ${count} documents in the collection "${collection}"${query ? " that matched the query" : ""}.`,
                    type: "text",
                },
            ],
            structuredContent: {
                count,
            },
        };
    }
}
