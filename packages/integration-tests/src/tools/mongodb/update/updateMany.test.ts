import {
    databaseCollectionParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    getResponseContent,
    defaultTestConfig,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UpdateManyOutput } from "@mongodb-js/mcp-tools-mongodb";
describeWithMongoDB({
    name: "updateMany tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "update-many",
            description:
                "Updates all documents that match the specified filter for a collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider updating them in batches.",
            operationType: "update",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "filter",
                    description:
                        "The selection criteria for the update, matching the syntax of the filter argument of db.collection.updateOne()",
                    type: "object",
                    required: false,
                },
                {
                    name: "update",
                    description:
                        "An update document describing the modifications to apply using update operator expressions",
                    type: "object",
                    required: true,
                },
                {
                    name: "upsert",
                    description: "Controls whether to insert a new document if no documents match the filter",
                    type: "boolean",
                    required: false,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "update-many",
            args: [
                {},
                { database: 123, collection: "bar", update: {} },
                { database: [], collection: "bar", update: {} },
                { database: "test", collection: "bar", update: [] },
                { database: "test", collection: "bar", update: {}, filter: 123 },
                { database: "test", collection: "bar", update: {}, upsert: "true" },
                { database: "test", collection: "bar", update: {}, filter: {}, upsert: "true" },
                { database: "test", collection: "bar", update: {}, filter: "TRUEPREDICATE", upsert: false },
            ],
        });
        describe("with non-existent database", () => {
            it("doesn't update any documents", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: "non-existent-db",
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual("No documents matched the filter.");
            });
        });
        describe("with non-existent collection", () => {
            it("doesn't update any documents", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .insertOne({ name: "old-name" });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "non-existent",
                        update: { $set: { name: "new-name" } },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual("No documents matched the filter.");
            });
        });
        describe("with existing collection", () => {
            beforeEach(async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .insertMany([
                        { name: "old-name", value: 1 },
                        { name: "old-name", value: 2 },
                        { name: "old-name", value: 3 },
                    ]);
            });
            it("updates all documents without filter", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual("Matched 3 document(s). Modified 3 document(s).");
                const structuredContent = response.structuredContent as UpdateManyOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("coll1");
                expect(structuredContent.matchedCount).toBe(3);
                expect(structuredContent.modifiedCount).toBe(3);
                expect(structuredContent.upsertedCount).toBe(0);
                expect(structuredContent.upsertedId).toBeUndefined();
                const docs = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .find({})
                    .toArray();
                expect(docs).toHaveLength(3);
                for (const doc of docs) {
                    expect(doc.name).toEqual("new-name");
                }
            });
            it("updates all documents that match the filter", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                        filter: { value: { $gt: 1 } },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual("Matched 2 document(s). Modified 2 document(s).");
                const docs = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .find({})
                    .toArray();
                expect(docs).toHaveLength(3);
                for (const doc of docs) {
                    if (doc.value > 1) {
                        expect(doc.name).toEqual("new-name");
                    } else {
                        expect(doc.name).toEqual("old-name");
                    }
                }
            });
            it("upserts a new document if no documents match the filter", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                        filter: { value: 4 },
                        upsert: true,
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toContain("Matched 0 document(s). Upserted 1 document with id:");
                const structuredContent = response.structuredContent as UpdateManyOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("coll1");
                expect(structuredContent.matchedCount).toBe(0);
                expect(structuredContent.modifiedCount).toBe(0);
                expect(structuredContent.upsertedCount).toBe(1);
                expect(structuredContent.upsertedId).toBeDefined();
                expect(typeof structuredContent.upsertedId).toBe("string");
                const docs = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .find({})
                    .toArray();
                expect(docs).toHaveLength(4);
                for (const doc of docs) {
                    if (doc.value === 4) {
                        expect(doc.name).toEqual("new-name");
                    } else {
                        expect(doc.name).toEqual("old-name");
                    }
                }
            });
            it("doesn't upsert a new document if no documents match the filter and upsert is false", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                        filter: { value: 4 },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toContain("No documents matched the filter.");
                const docs = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("coll1")
                    .find({})
                    .toArray();
                expect(docs).toHaveLength(3);
                for (const doc of docs) {
                    expect(doc.name).toEqual("old-name");
                }
            });
        });
        validateAutoConnectBehavior({
            integration,
            name: "update-many",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: { $set: { name: "new-name" } },
                    },
                    expectedResponse: "No documents matched the filter.",
                };
            },
        });
    },
});
describeWithMongoDB({
    name: "updateMany tool with server-side JavaScript operators",
    fn: (integration) => {
        // Expressions embedded in the update document to trigger the guard. In a plain $set the server stores them
        // as literal values and never runs them; these tests only check what the tool layer does with them.
        const serverSideJsExpressions = [
            {
                operator: "$function",
                expression: { $function: { body: "function(age) { return age > 8; }", args: ["$age"], lang: "js" } },
            },
            {
                operator: "$accumulator",
                expression: {
                    $accumulator: {
                        init: "function() { return 0; }",
                        accumulate: "function(state) { return state; }",
                        accumulateArgs: [],
                        merge: "function(a) { return a; }",
                        lang: "js",
                    },
                },
            },
            { operator: "$where", expression: { $where: "function() { return this.age > 8; }" } },
        ];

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
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        filter: { $where: "function() { return this.age > 8; }" },
                        update: { $set: { adult: true } },
                    },
                });
                const content = getResponseContent(response.content);
                if (jsDisabled) {
                    expect(content).toContain(`The "$where" operator is not allowed.`);
                } else {
                    expect(content).not.toContain("server-side JavaScript operators");
                    expect(content).toContain("Matched 1 document(s)");
                }
            });

            for (const { operator, expression } of serverSideJsExpressions) {
                it(`${jsDisabled ? "rejects" : "forwards"} update documents using ${operator} when disableServerSideJs is ${jsDisabled}`, async () => {
                    integration.mcpServer().userConfig.disableServerSideJs = jsDisabled;
                    const connectionId = await integration.connectMcpClient();
                    const response = await integration.mcpClient().callTool({
                        name: "update-many",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "people",
                            filter: { name: "Peter" },
                            update: { $set: { adult: expression } },
                        },
                    });
                    const content = getResponseContent(response.content);
                    if (jsDisabled) {
                        expect(content).toContain(`The "${operator}" operator is not allowed.`);
                        const docs = await integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("people")
                            .find({ adult: { $exists: true } })
                            .toArray();
                        expect(docs).toHaveLength(0);
                    } else {
                        expect(content).not.toContain("server-side JavaScript operators");
                        expect(content).toContain("Matched 1 document(s). Modified 1 document(s).");
                    }
                });
            }
        }

        it("rejects update documents using server-side JavaScript before running the indexCheck explain", async () => {
            integration.mcpServer().userConfig.disableServerSideJs = true;
            integration.mcpServer().userConfig.indexCheck = true;
            try {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-many",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        filter: { name: "Peter" },
                        update: { $set: { adult: serverSideJsExpressions[0]?.expression } },
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toContain(`The "$function" operator is not allowed.`);
                expect(content).not.toContain("index");
            } finally {
                integration.mcpServer().userConfig.indexCheck = false;
            }
        });
    },
});
describeWithMongoDB({
    name: "update-many tool with low timeoutMs rejects slow operations",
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
                name: "update-many",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    filter: { $where: "function() { sleep(1000); return true; }" },
                    update: { $set: { checked: true } },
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
