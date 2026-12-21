import {
    getResponseContent,
    databaseCollectionParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    defaultTestConfig,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeleteManyOutput } from "@mongodb-js/mcp-tools-mongodb";
describeWithMongoDB({
    name: "deleteMany tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "delete-many",
            description: "Removes all documents that match the filter from a MongoDB collection",
            operationType: "delete",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "filter",
                    type: "object",
                    description:
                        "The query filter, specifying the deletion criteria. Matches the syntax of the filter argument of db.collection.deleteMany()",
                    required: false,
                },
            ],
        });
        describe("with invalid arguments", () => {
            validateThrowsForInvalidArguments({
                integration,
                name: "delete-many",
                args: [
                    {},
                    { collection: "bar", database: 123, filter: {} },
                    { collection: [], database: "test", filter: {} },
                    { collection: "bar", database: "test", filter: "my-document" },
                    { collection: "bar", database: "test", filter: [{ name: "Peter" }] },
                ],
            });
        });
        it("doesn't create the collection if it doesn't exist", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "delete-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    filter: {},
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Deleted `0` document(s) from the requested collection.");
            const collections = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .listCollections()
                .toArray();
            expect(collections).toHaveLength(0);
        });
        const insertDocuments = async (): Promise<void> => {
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("coll1")
                .insertMany([
                    { age: 10, name: "Peter" },
                    { age: 20, name: "John" },
                    { age: 30, name: "Mary" },
                    { age: 40, name: "Lucy" },
                ]);
        };
        const validateDocuments = async (expected: object[]): Promise<void> => {
            const documents = await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("coll1")
                .find()
                .toArray();
            expect(documents).toHaveLength(expected.length);
            for (const expectedDocument of expected) {
                expect(documents).toContainEqual(expect.objectContaining(expectedDocument));
            }
        };
        it("deletes documents matching the filter", async () => {
            await insertDocuments();
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "delete-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    filter: { age: { $gt: 20 } },
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Deleted `2` document(s) from the requested collection.");
            const structuredContent = response.structuredContent as DeleteManyOutput;
            expect(structuredContent.database).toBe(integration.randomDbName());
            expect(structuredContent.collection).toBe("coll1");
            expect(structuredContent.deletedCount).toBe(2);
            await validateDocuments([
                { age: 10, name: "Peter" },
                { age: 20, name: "John" },
            ]);
        });
        it("when filter doesn't match, deletes nothing", async () => {
            await insertDocuments();
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "delete-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    filter: { age: { $gt: 100 } },
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Deleted `0` document(s) from the requested collection.");
            await validateDocuments([
                { age: 10, name: "Peter" },
                { age: 20, name: "John" },
                { age: 30, name: "Mary" },
                { age: 40, name: "Lucy" },
            ]);
        });
        it("with empty filter, deletes all documents", async () => {
            await insertDocuments();
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "delete-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "coll1",
                    filter: {},
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Deleted `4` document(s) from the requested collection.");
            await validateDocuments([]);
        });
        validateAutoConnectBehavior({
            integration,
            name: "delete-many",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        filter: {},
                    },
                    expectedResponse: "Deleted `0` document(s) from the requested collection.",
                };
            },
        });
    },
});
describeWithMongoDB({
    name: "deleteMany tool with server-side JavaScript operators",
    fn: (integration) => {
        afterEach(() => {
            integration.mcpServer().userConfig.disableServerSideJs = true;
        });
        beforeEach(async () => {
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                ]);
        });
        for (const jsDisabled of [true, false]) {
            it(`${jsDisabled ? "rejects" : "allows"} filters using $where when disableServerSideJs is ${jsDisabled}`, async () => {
                integration.mcpServer().userConfig.disableServerSideJs = jsDisabled;
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "delete-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        filter: { $where: "function() { return this.age > 8; }" },
                    },
                });
                const content = getResponseContent(response.content);
                if (jsDisabled) {
                    expect(content).toContain(`The "$where" operator is not allowed.`);
                } else {
                    expect(content).not.toContain("server-side JavaScript operators");
                    expect(content).toContain("Deleted `1` document(s) from the requested collection.");
                }
            });
        }
    },
});
describeWithMongoDB({
    name: "delete-many tool with low timeoutMs rejects slow operations",
    fn: (integration) => {
        beforeEach(async () => {
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                ]);
        });
        it("should fail when timeoutMs is too low for a slow operation", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "delete-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    filter: { $where: "function() { sleep(1000); return true; }" },
                },
            });
            expect(response.isError).toBe(true);
            expect(getResponseContent(response.content)).toMatch(/exceeded time limit/i);
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, timeoutMs: 100, disableServerSideJs: false }),
    },
});
