import { CollOperationArgs, connectionScopedArgsShape, MongoDBToolBase } from "../../mongodbTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType } from "@mongodb-js/mcp-types";
import { escapeMarkdown } from "../../helpers/escapeMarkdown.js";
import { z } from "zod";

const DropCollectionOutputSchema = {
    database: z.string(),
    collection: z.string(),
    dropped: z.boolean(),
};

export type DropCollectionOutput = z.infer<z.ZodObject<typeof DropCollectionOutputSchema>>;

const DropCollectionArgsShapeVariants = connectionScopedArgsShape(CollOperationArgs);

export class DropCollectionTool extends MongoDBToolBase {
    static toolName = "drop-collection";
    public title = "Drop Collection";
    public description =
        "Removes a collection or view from the database. The method also removes any indexes associated with the dropped collection.";
    public argsShape(): typeof DropCollectionArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(DropCollectionArgsShapeVariants);
    }
    public override outputSchema(): typeof DropCollectionOutputSchema {
        return DropCollectionOutputSchema;
    }
    static operationType: OperationType = "delete";

    protected async execute({
        connectionId,
        database,
        collection,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);
        const result = await provider.dropCollection(
            database,
            collection,
            await this.getWriteOperationOptions(connectionId)
        );

        return {
            content: [
                {
                    text: `${result ? "Successfully dropped" : "Failed to drop"} the requested collection from the requested database.`,
                    type: "text",
                },
            ],
            structuredContent: {
                database,
                collection,
                dropped: result,
            },
        };
    }

    protected getConfirmationMessage({ database, collection }: ToolArgs<ReturnType<typeof this.argsShape>>): string {
        return (
            `You are about to drop the **${escapeMarkdown(collection)}** collection from the **${escapeMarkdown(database)}** database:\n\n` +
            "This operation will permanently remove the collection and all its data, including indexes.\n\n" +
            "**Do you confirm the execution of the action?**"
        );
    }
}
