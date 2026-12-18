import { z } from "zod";
import type { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { CollOperationArgs, connectionScopedArgsShape, MongoDBToolBase } from "../../mongodbTool.js";
import { type ToolArgs, formatUntrustedData, type ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType } from "@mongodb-js/mcp-types";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";
const DropIndexOutputSchema = {
    database: z.string(),
    collection: z.string(),
    indexName: z.string(),
    dropped: z.boolean(),
};

export type DropIndexOutput = z.infer<z.ZodObject<typeof DropIndexOutputSchema>>;

const DropIndexArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    indexName: z.string().nonempty().describe("The name of the index to be dropped."),
    type: z
        .enum(["classic", "search"])
        .describe(
            "The type of index to be deleted. Use 'classic' for standard indexes and 'search' for atlas search and vector search indexes."
        ),
});

export class DropIndexTool extends MongoDBToolBase {
    static toolName = "drop-index";
    public title = "Drop Index";
    public description = "Drop an index for the provided database and collection.";
    public argsShape(): typeof DropIndexArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(DropIndexArgsShapeVariants);
    }
    public override outputSchema(): typeof DropIndexOutputSchema {
        return DropIndexOutputSchema;
    }
    static operationType: OperationType = "delete";

    protected async execute(
        toolArgs: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(toolArgs.connectionId);
        switch (toolArgs.type) {
            case "classic":
                return this.dropClassicIndex(provider, toolArgs);
            case "search":
                return this.dropSearchIndex(provider, toolArgs);
        }
    }

    private async dropClassicIndex(
        provider: NodeDriverServiceProvider,
        { connectionId, database, collection, indexName }: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const result = await provider.runCommand(
            database,
            this.withTimeLimit(
                { dropIndexes: collection, index: indexName },
                await this.getWriteOperationOptions(connectionId)
            )
        );

        return {
            content: formatUntrustedData(
                this.server.config,
                `${result.ok ? "Successfully dropped" : "Failed to drop"} the index from the provided namespace.`,
                JSON.stringify({
                    indexName,
                    namespace: `${database}.${collection}`,
                })
            ),
            isError: result.ok ? undefined : true,
            structuredContent: {
                database,
                collection,
                indexName,
                dropped: Boolean(result.ok),
            },
        };
    }

    private async dropSearchIndex(
        provider: NodeDriverServiceProvider,
        { connectionId, database, collection, indexName }: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        await this.assertSearchSupported(connectionId);
        const indexes = await provider.getSearchIndexes(
            database,
            collection,
            indexName,
            await this.getWriteOperationOptions(connectionId)
        );
        if (indexes.length === 0) {
            return {
                content: formatUntrustedData(
                    this.server.config,
                    "Index does not exist in the provided namespace.",
                    JSON.stringify({ indexName, namespace: `${database}.${collection}` })
                ),
                isError: true,
                structuredContent: {
                    database,
                    collection,
                    indexName,
                    dropped: false,
                },
            };
        }

        await provider.dropSearchIndex(database, collection, indexName);
        return {
            content: formatUntrustedData(
                this.server.config,
                "Successfully dropped the index from the provided namespace.",
                JSON.stringify({
                    indexName,
                    namespace: `${database}.${collection}`,
                })
            ),
            structuredContent: {
                database,
                collection,
                indexName,
                dropped: true,
            },
        };
    }

    protected getConfirmationMessage({
        database,
        collection,
        indexName,
        type,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        return (
            `You are about to drop the ${type === "search" ? "search index" : "index"} named **${escapeMarkdown(indexName)}** from the **${escapeMarkdown(database)}.${escapeMarkdown(collection)}** namespace:\n\n` +
            "This operation will permanently remove the index and might affect the performance of queries relying on this index.\n\n" +
            "**Do you confirm the execution of the action?**"
        );
    }
}
