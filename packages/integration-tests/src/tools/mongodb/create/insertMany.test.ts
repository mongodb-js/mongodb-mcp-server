import {
    getResponseContent,
    databaseCollectionParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    expectDefined,
} from "../../../integrationHelpers.js";
import {
    describeWithMongoDB,
    validateAutoConnectBehavior,
    createVectorSearchIndexAndWait,
    waitUntilSearchIsReady,
} from "../../../mongodbHelpers.js";
import type { InsertManyOutput } from "@mongodb-js/mcp-tools-mongodb";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import type { Collection } from "mongodb";
import type { TelemetryToolEvent as ToolEvent } from "@mongodb-js/mcp-atlas-telemetry";
describeWithMongoDB({
    name: "insertMany tool when search is disabled",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "insert-many",
            description:
                "Insert an array of documents into a MongoDB collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider inserting them in batches.",
            operationType: "create",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "documents",
                    type: "array",
                    description:
                        "The array of documents to insert, matching the syntax of the document argument of db.collection.insertMany().",
                    required: true,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "insert-many",
            args: [
                {},
                { collection: "bar", database: 123, documents: [] },
                { collection: [], database: "test", documents: [] },
                { collection: "bar", database: "test", documents: "my-document" },
                { collection: "bar", database: "test", documents: { name: "Peter" } },
                { connectionId: "test", collection: "bar", database: "test", documents: [] },
            ],
        });
        const validateDocuments = async (collection: string, expectedDocuments: object[]): Promise<void> => {
            const collections = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .listCollections()
                .toArray();
            expectDefined(collections.find((c) => c.name === collection));
            const docs = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection(collection)
                .find()
                .toArray();
            expect(docs).toHaveLength(expectedDocuments.length);
            for (const expectedDocument of expectedDocuments) {
                expect(docs).toContainEqual(expect.objectContaining(expectedDocument));
            }
        };
        it("creates the namespace if necessary", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    documents: [{ prop1: "value1" }],
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain(`Inserted \`1\` document(s) into ${integration.randomDbName()}.coll1.`);
            // Validate structured content
            const structuredContent = response.structuredContent as InsertManyOutput;
            expect(structuredContent.database).toBe(integration.randomDbName());
            expect(structuredContent.collection).toBe("coll1");
            expect(structuredContent.insertedCount).toBe(1);
            expect(structuredContent.insertedIds).toHaveLength(1);
            await validateDocuments("coll1", [{ prop1: "value1" }]);
        });
        it("returns int64 ids as Extended JSON and leaves other ids unchanged", async () => {
            const objectId = new ObjectId().toString();
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    documents: [
                        { _id: { $numberLong: "9007199254740993" } },
                        { _id: { $oid: objectId } },
                        { _id: "a" },
                    ],
                },
            });
            const structuredContent = response.structuredContent as InsertManyOutput;
            // The test client skips serialization, so compare the JSON that a real client receives.
            expect(JSON.parse(JSON.stringify(structuredContent.insertedIds))).toEqual([
                { $numberLong: "9007199254740993" },
                objectId,
                "a",
            ]);
        });
        it("returns an error when inserting duplicates", async () => {
            const { insertedIds } = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("coll1")
                .insertMany([{ prop1: "value1" }]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    documents: [{ prop1: "value1", _id: { $oid: insertedIds[0] } }],
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Error running insert-many");
            expect(content).toContain("duplicate key error");
            expect(content).toContain(insertedIds[0]?.toString());
        });
        it("reports per-index failures and the inserted count on a partial failure", async () => {
            const existingId = new ObjectId();
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("coll1")
                .insertMany([{ _id: existingId, prop1: "existing" }]);

            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    documents: [
                        { prop1: "first" },
                        { _id: { $oid: existingId.toString() }, prop1: "duplicate" },
                        { prop1: "third" },
                    ],
                },
            });

            expect(response.isError).toBe(true);
            const content = getResponseContent(response.content);
            expect(content).toContain(
                `Error running insert-many: 1 of 3 document(s) failed to insert into ${integration.randomDbName()}.coll1.`
            );
            expect(content).toContain("1 document(s) were inserted.");
            expect(content).toContain("- index 1 (code 11000)");
            expect(content).toContain(existingId.toString());
            expect(content).toContain("documents after the first failing index were not attempted");

            // Ordered semantics: the document before the failing index was inserted,
            // the failing one and everything after it were not.
            const docs = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("coll1")
                .find()
                .toArray();
            expect(docs).toHaveLength(2);
            expect(docs).toContainEqual(expect.objectContaining({ prop1: "existing" }));
            expect(docs).toContainEqual(expect.objectContaining({ prop1: "first" }));
            expect(docs).not.toContainEqual(expect.objectContaining({ prop1: "duplicate" }));
            expect(docs).not.toContainEqual(expect.objectContaining({ prop1: "third" }));
        });

        it("should emit tool event without auto-embedding usage metadata", async () => {
            const mockEmitEvents = vi.spyOn(integration.mcpServer()["telemetry"], "emitEvents");
            vi.spyOn(integration.mcpServer()["telemetry"], "isTelemetryEnabled").mockReturnValue(true);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "test",
                    documents: [{ title: "The Matrix" }],
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Documents were inserted successfully.");
            expect(mockEmitEvents).toHaveBeenCalled();
            const emittedEvent = (mockEmitEvents.mock.lastCall?.[0] as ToolEvent[] | undefined)?.[0];
            expectDefined(emittedEvent);
            expect(emittedEvent.properties.embeddingsGeneratedBy).toBeUndefined();
        });
        validateAutoConnectBehavior({
            integration,
            name: "insert-many",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        documents: [{ prop1: "value1" }],
                    },
                    expectedResponse: `Inserted \`1\` document(s) into ${integration.randomDbName()}.coll1.`,
                };
            },
        });
    },
});
describeWithMongoDB({
    name: "insertMany tool when search is enabled",
    fn: (integration) => {
        let collection: Collection;
        let database: string;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            database = integration.randomDbName();
            collection = await integration.mongoClient().db(database).createCollection("test");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
        });
        afterEach(async () => {
            await collection.drop();
        });
        validateToolMetadata({
            integration,
            name: "insert-many",
            description:
                "Insert an array of documents into a MongoDB collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider inserting them in batches.",
            operationType: "create",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "documents",
                    type: "array",
                    description:
                        "The array of documents to insert, matching the syntax of the document argument of db.collection.insertMany().",
                    required: true,
                },
            ],
        });
        it("inserts a document when the embedding is correct", async () => {
            await createVectorSearchIndexAndWait({
                mongoClient: integration.mongoClient(),
                database: database,
                collection: "test",
                fields: [
                    {
                        type: "vector",
                        path: "embedding",
                        numDimensions: 8,
                        similarity: "euclidean",
                        quantization: "scalar",
                    },
                ],
            });
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database,
                    collection: "test",
                    documents: [{ embedding: [1, 2, 3, 4, 5, 6, 7, 8] }],
                },
            });
            const content = getResponseContent(response.content);
            const insertedIds = extractInsertedIds(content);
            expect(insertedIds).toHaveLength(1);
            // Validate structured content
            const structuredContent = response.structuredContent as InsertManyOutput;
            expect(structuredContent.database).toBe(database);
            expect(structuredContent.collection).toBe("test");
            expect(structuredContent.insertedCount).toBe(1);
            expect(structuredContent.insertedIds).toHaveLength(1);
            expect(structuredContent.insertedIds[0]).toEqual(insertedIds[0]);
            const docCount = await collection.countDocuments({ _id: insertedIds[0] });
            expect(docCount).toBe(1);
        });
    },
    config: {
        downloadOptions: { search: true },
    },
});
describeWithMongoDB({
    name: "insertMany tool with auto-embed index",
    fn: (integration) => {
        let collection: Collection;
        let database: string;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            database = integration.randomDbName();
            collection = await integration.mongoClient().db(database).createCollection("test");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            await collection.createSearchIndexes([
                {
                    type: "vectorSearch",
                    name: "my-auto-embed-index",
                    definition: {
                        fields: [{ type: "autoEmbed", path: "plot", model: "voyage-4-large", modality: "text" }],
                    },
                },
            ]);
        });
        it("should be able to insert document and have embeddings auto-generated", async () => {
            const response = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId,
                    database,
                    collection: "test",
                    documents: [{ plot: "A movie about alien" }, { plot: "Random movie about cupcake" }],
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain(`Inserted \`2\` document(s) into ${integration.randomDbName()}.test.`);
        });
    },
    config: {
        downloadOptions: {
            autoEmbed: true,
            mongotPassword: process.env.MDB_MONGOT_PASSWORD as string,
            voyageIndexingKey: process.env.MDB_VOYAGE_API_KEY as string,
            voyageQueryKey: process.env.MDB_VOYAGE_API_KEY as string,
        },
    },
});
function extractInsertedIds(content: string): ObjectId[] {
    expect(content).toContain("Documents were inserted successfully.");
    expect(content).toContain("Inserted IDs:");
    const match = content.match(/Inserted IDs:\s(.*)/);
    const group = match?.[1];
    return (
        group
            ?.split(",")
            .map((e) => e.trim())
            .map((e) => ObjectId.createFromHexString(e)) ?? []
    );
}
