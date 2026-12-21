import { z } from "zod";
import { bsonToNumber } from "../../helpers/bsonToNumber.js";
import { MongoBulkWriteError, type WriteError } from "mongodb";
import { CollOperationArgs, connectionScopedArgsShape, MongoDBToolBase } from "../../mongodbTool.js";
import { ANY_ARRAY_ITEMS, type ToolArgs, formatUntrustedData, type ToolResult } from "@mongodb-js/mcp-core";
import type { CallToolResult, OperationType } from "@mongodb-js/mcp-types";
import { zEJSON } from "../../args.js";

/** Cap the per-index failure list so a large batch of failures can't blow up the response. */
const MAX_REPORTED_WRITE_ERRORS = 10;

const InsertManyOutputSchema = {
    database: z.string(),
    collection: z.string(),
    insertedCount: z.number(),
    insertedIds: z.array(z.unknown()).meta(ANY_ARRAY_ITEMS),
};

export type InsertManyOutput = z.infer<z.ZodObject<typeof InsertManyOutputSchema>>;

const InsertManyArgsShapeVariants = connectionScopedArgsShape({
    ...CollOperationArgs,
    documents: z
        .array(zEJSON().describe("An individual MongoDB document"))
        .min(1)
        .describe(
            "The array of documents to insert, matching the syntax of the document argument of db.collection.insertMany()."
        ),
});

export class InsertManyTool extends MongoDBToolBase {
    static toolName = "insert-many";
    public title = "Insert Documents";
    public description =
        "Insert an array of documents into a MongoDB collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider inserting them in batches.";
    public argsShape(): typeof InsertManyArgsShapeVariants.preconfigured {
        return this.selectConnectionScopedArgsShape(InsertManyArgsShapeVariants);
    }
    public override outputSchema(): typeof InsertManyOutputSchema {
        return InsertManyOutputSchema;
    }
    static operationType: OperationType = "create";

    protected async execute({
        connectionId,
        database,
        collection,
        documents,
    }: ToolArgs<ReturnType<typeof this.argsShape>>): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const provider = await this.resolveConnection(connectionId);

        const result = await provider.insertMany(
            database,
            collection,
            documents,
            await this.getWriteOperationOptions(connectionId)
        );
        const insertedIds = Object.values(result.insertedIds);

        // The driver forwards the server's count unchanged rather than computing
        // it, so a `Long` here is possible and would fail the `z.number()` output
        // schema. MCP-534.
        const insertedCount = bsonToNumber(result.insertedCount) ?? 0;
        const content = formatUntrustedData(
            this.server.config,
            "Documents were inserted successfully.",
            `Inserted \`${insertedCount}\` document(s) into ${database}.${collection}.`,
            `Inserted IDs: ${insertedIds.join(", ")}`
        );
        return {
            content,
            structuredContent: {
                database,
                collection,
                insertedCount,
                insertedIds,
            },
        };
    }

    protected override async handleError(
        error: unknown,
        args: ToolArgs<ReturnType<typeof this.argsShape>>
    ): Promise<CallToolResult> {
        // A bulk write failure is usually partial: with the driver's default
        // ordered inserts, every document before the first failing index was
        // inserted and everything after it was skipped. The generic handler
        // flattens this to a single message, losing which documents made it in
        // and which failed — report both so the caller can retry precisely.
        if (error instanceof MongoBulkWriteError) {
            const writeErrors: WriteError[] = Array.isArray(error.writeErrors)
                ? (error.writeErrors as WriteError[])
                : [error.writeErrors as WriteError];
            const failedLines = writeErrors
                .slice(0, MAX_REPORTED_WRITE_ERRORS)
                .map(
                    (writeError) =>
                        `- index ${writeError.index} (code ${writeError.code}): ${this.server.keychain.redact(
                            writeError.errmsg ?? "unknown write error"
                        )}`
                );
            if (writeErrors.length > MAX_REPORTED_WRITE_ERRORS) {
                failedLines.push(`- ...and ${writeErrors.length - MAX_REPORTED_WRITE_ERRORS} more write error(s)`);
            }

            const description = [
                `Error running ${this.name}: ${writeErrors.length} of ${args.documents.length} document(s) failed to insert into ${args.database}.${args.collection}.`,
                `${error.insertedCount} document(s) were inserted.`,
                "Because inserts are ordered, documents after the first failing index were not attempted.",
                "Fix or remove the failing document(s) and retry with only the documents that were not inserted.",
            ].join(" ");

            return {
                content: formatUntrustedData(this.server.config, description, ...failedLines),
                isError: true,
            };
        }

        return super.handleError(error, args);
    }
}
