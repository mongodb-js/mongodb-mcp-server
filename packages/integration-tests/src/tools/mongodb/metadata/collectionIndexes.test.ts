import { MongoServerError, type Collection, type IndexDirection } from "mongodb";
import type { CollectionIndexesOutput } from "@mongodb-js/mcp-tools-mongodb";
import {
    databaseCollectionParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    getResponseElements,
    databaseCollectionInvalidArgs,
    getDataFromUntrustedContent,
    getResponseContent,
    expectDefined,
} from "../../../integrationHelpers.js";
import {
    describeWithMongoDB,
    validateAutoConnectBehavior,
    waitUntilSearchIndexIsQueryable,
    waitUntilSearchIsReady,
} from "../../../mongodbHelpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
const getIndexesFromContent = (content?: string): Array<unknown> => {
    const data = getDataFromUntrustedContent(content || "");
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return JSON.parse(data);
};
describeWithMongoDB({
    name: "collectionIndexes tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "collection-indexes",
            description: "Describe the indexes for a collection or view",
            operationType: "metadata",
            parameters: databaseCollectionParameters,
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "collection-indexes",
            args: databaseCollectionInvalidArgs,
        });
        it("can inspect indexes on non-existent database", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: "non-existent", collection: "people" },
            });
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(1);
            expect(elements[0]?.text).toEqual(
                "The indexes for the requested namespace cannot be determined because the collection does not exist."
            );
        });
        it("returns the _id index for a new collection", async () => {
            await integration.mongoClient().db(integration.randomDbName()).createCollection("people");
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "people" },
            });
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(2);
            expect(elements[0]?.text).toEqual("Found 1 classic indexes in the requested collection:");
            const indexDefinitions = getIndexesFromContent(elements[1]?.text);
            expect(indexDefinitions).toEqual([{ name: "_id_", key: { _id: 1 } }]);
            // Validate structured content matches
            const structuredContent = response.structuredContent as CollectionIndexesOutput;
            expect(structuredContent.classicIndexes).toEqual([{ name: "_id_", key: { _id: 1 } }]);
            expect(structuredContent.searchIndexes).toEqual([]);
            expect(structuredContent.classicIndexesCount).toBe(1);
            expect(structuredContent.searchIndexesCount).toBe(0);
        });
        it("returns all indexes for a collection", async () => {
            await integration.mongoClient().db(integration.randomDbName()).createCollection("people");
            const indexTypes: IndexDirection[] = [-1, 1, "2d", "2dsphere", "text", "hashed"];
            const indexNames: Map<IndexDirection, string> = new Map();
            for (const indexType of indexTypes) {
                const indexName = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("people")
                    .createIndex({ [`prop_${indexType}`]: indexType });
                indexNames.set(indexType, indexName);
            }
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "people" },
            });
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(2);
            expect(elements[0]?.text).toEqual(
                `Found ${indexTypes.length + 1} classic indexes in the requested collection:`
            );
            const indexDefinitions = getIndexesFromContent(elements[1]?.text);
            expect(indexDefinitions).toContainEqual({ name: "_id_", key: { _id: 1 } });
            for (const indexType of indexTypes) {
                let expectedDefinition = { [`prop_${indexType}`]: indexType };
                if (indexType === "text") {
                    expectedDefinition = { _fts: "text", _ftsx: 1 };
                }
                expect(indexDefinitions).toContainEqual({
                    name: indexNames.get(indexType),
                    key: expectedDefinition,
                });
            }
            // Validate structured content matches
            const structuredContent = response.structuredContent as CollectionIndexesOutput;
            expect(structuredContent.classicIndexes).toHaveLength(indexTypes.length + 1);
            expect(structuredContent.searchIndexes).toEqual([]);
            expect(structuredContent.classicIndexesCount).toBe(indexTypes.length + 1);
            expect(structuredContent.searchIndexesCount).toBe(0);
            // Verify structured content contains the same indexes as content
            expect(structuredContent.classicIndexes).toContainEqual({ name: "_id_", key: { _id: 1 } });
            for (const indexType of indexTypes) {
                let expectedDefinition = { [`prop_${indexType}`]: indexType };
                if (indexType === "text") {
                    expectedDefinition = { _fts: "text", _ftsx: 1 };
                }
                expect(structuredContent.classicIndexes).toContainEqual({
                    name: indexNames.get(indexType),
                    key: expectedDefinition,
                });
            }
        });
        it("returns index options", async () => {
            const people = integration.mongoClient().db(integration.randomDbName()).collection("people");
            await people.createIndexes([
                { key: { email: 1 }, name: "email_1", unique: true, sparse: true },
                { key: { createdAt: 1 }, name: "createdAt_1", expireAfterSeconds: 3600, hidden: true },
                { key: { age: 1 }, name: "age_1", partialFilterExpression: { age: { $gt: 18 } } },
                {
                    key: { updatedAt: 1 },
                    name: "updatedAt_1",
                    partialFilterExpression: { updatedAt: { $gt: new Date("2024-01-01T00:00:00.000Z") } },
                },
            ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "people" },
            });
            const expectedIndexes = [
                { name: "_id_", key: { _id: 1 } },
                { name: "email_1", key: { email: 1 }, unique: true, sparse: true },
                { name: "createdAt_1", key: { createdAt: 1 }, expireAfterSeconds: 3600, hidden: true },
                { name: "age_1", key: { age: 1 }, partialFilterExpression: { age: { $gt: 18 } } },
                {
                    name: "updatedAt_1",
                    key: { updatedAt: 1 },
                    partialFilterExpression: { updatedAt: { $gt: { $date: "2024-01-01T00:00:00.000Z" } } },
                },
            ];
            const elements = getResponseElements(response.content);
            const indexDefinitions = getIndexesFromContent(elements[1]?.text);
            const structuredContent = response.structuredContent as CollectionIndexesOutput;
            expect(indexDefinitions).toHaveLength(expectedIndexes.length);
            expect(structuredContent.classicIndexes).toHaveLength(expectedIndexes.length);
            for (const expectedIndex of expectedIndexes) {
                expect(indexDefinitions).toContainEqual(expectedIndex);
                expect(structuredContent.classicIndexes).toContainEqual(expectedIndex);
            }
        });
        validateAutoConnectBehavior({
            integration,
            name: "collection-indexes",
            validation: () => {
                return {
                    args: { database: integration.randomDbName(), collection: "coll1" },
                    expectedResponse: `The indexes for the requested namespace cannot be determined because the collection does not exist.`,
                };
            },
        });
    },
});
const SEARCH_TIMEOUT = 20000;
describeWithMongoDB({
    name: "collection-indexes tool with Search",
    fn: (integration) => {
        let collection: Collection;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            collection = integration.mongoClient().db(integration.randomDbName()).collection("foo");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
        });
        describe("when the namespace is a view", () => {
            it("returns no classic indexes and explains why, without an error", async () => {
                const db = integration.mongoClient().db(integration.randomDbName());
                await db.collection("src").insertOne({ a: 1 });
                await db.createCollection("v", { viewOn: "src", pipeline: [] });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "v" },
                });
                expect(response.isError).toBeFalsy();
                const note = `"v" is a view: views have no classic indexes of their own. Queries use the indexes of the source "src".`;
                const elements = getResponseElements(response.content);
                expect(elements[0]?.text).toEqual(
                    `"v" is a view: views have no classic indexes of their own. Queries use the indexes of its source, given below:`
                );
                // viewOn is read from the database, so it is in the untrusted block.
                expect(elements[1]?.text).toContain('{"viewOn":"src"}');
                const structured = response.structuredContent as CollectionIndexesOutput;
                expect(structured.classicIndexes).toEqual([]);
                expect(structured.classicIndexesCount).toBe(0);
                expect(structured.viewOn).toBe("src");
                expect(structured.note).toEqual(note);
            });

            it("does not add the view fields for a collection", async () => {
                await integration.mongoClient().db(integration.randomDbName()).createCollection("plain");
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "plain" },
                });
                const structured = response.structuredContent as CollectionIndexesOutput;
                expect(structured).not.toHaveProperty("viewOn");
                expect(structured).not.toHaveProperty("note");
                expect(structured.classicIndexesCount).toBe(1);
            });
        });
        describe("when the collection does not exist", () => {
            it("returns an empty list of indexes", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: "any", collection: "foo" },
                });
                const responseContent = getResponseContent(response.content);
                expect(responseContent).toContain(
                    "The indexes for the requested namespace cannot be determined because the collection does not exist."
                );
                expect(response.structuredContent).toBeUndefined();
            });
        });
        describe("when there are no search indexes", () => {
            beforeEach(async () => {
                await collection.createIndexes([{ key: { foo: 1 } }]);
            });
            it("returns just the regular indexes", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
                });
                const responseElements = getResponseElements(response.content);
                expect(responseElements).toHaveLength(2);
                // Expect 2 indexes - _id_ and foo_1
                expect(responseElements[0]?.text).toContain("Found 2 classic indexes in the requested collection");
                const responseContent = getResponseContent(response.content);
                expect(responseContent).not.toContain("search and vector search indexes");
                // Validate structured content
                const structuredContent = response.structuredContent as CollectionIndexesOutput;
                expect(structuredContent.classicIndexes).toHaveLength(2); // _id_ and foo_1
                expect(structuredContent.searchIndexes).toEqual([]);
                expect(structuredContent.classicIndexesCount).toBe(2);
                expect(structuredContent.searchIndexesCount).toBe(0);
            });
        });
        describe("when there are vector search indexes", () => {
            beforeEach(async () => {
                await collection.insertOne({
                    field1: "yay",
                    age: 1,
                    field1_embeddings: [1, 2, 3, 4],
                });
                await collection.createSearchIndexes([
                    {
                        name: "my-vector-index",
                        definition: {
                            fields: [
                                { type: "vector", path: "field1_embeddings", numDimensions: 4, similarity: "cosine" },
                            ],
                        },
                        type: "vectorSearch",
                    },
                    {
                        name: "my-mixed-index",
                        definition: {
                            fields: [
                                {
                                    type: "vector",
                                    path: "field1_embeddings",
                                    numDimensions: 4,
                                    similarity: "euclidean",
                                },
                                { type: "filter", path: "age" },
                            ],
                        },
                        type: "vectorSearch",
                    },
                ]);
            });
            it("returns the list of existing indexes", { timeout: SEARCH_TIMEOUT }, async () => {
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
                });
                const elements = getResponseElements(response.content);
                expect(elements).toHaveLength(4);
                // Expect 1 regular index - _id_
                expect(elements[0]?.text).toContain(`Found 1 classic indexes in the requested collection:`);
                expect(elements[2]?.text).toContain(
                    `Found 2 search and vector search indexes in the requested collection:`
                );
                const indexDefinitions = getIndexesFromContent(elements[3]?.text) as {
                    name: string;
                    type: string;
                    latestDefinition: {
                        fields: unknown[];
                    };
                }[];
                expect(indexDefinitions).toHaveLength(2);
                const vectorIndexDefinition = indexDefinitions.find((def) => def.name === "my-vector-index");
                expectDefined(vectorIndexDefinition);
                expect(vectorIndexDefinition).toHaveProperty("name", "my-vector-index");
                expect(vectorIndexDefinition).toHaveProperty("type", "vectorSearch");
                const fields0 = vectorIndexDefinition.latestDefinition.fields;
                expect(fields0).toHaveLength(1);
                expect(fields0[0]).toHaveProperty("type", "vector");
                expect(fields0[0]).toHaveProperty("path", "field1_embeddings");
                const mixedIndexDefinition = indexDefinitions.find((def) => def.name === "my-mixed-index");
                expectDefined(mixedIndexDefinition);
                expect(mixedIndexDefinition).toHaveProperty("name", "my-mixed-index");
                expect(mixedIndexDefinition).toHaveProperty("type", "vectorSearch");
                const fields1 = mixedIndexDefinition.latestDefinition.fields;
                expectDefined(fields1);
                expect(fields1).toHaveLength(2);
                expect(fields1[0]).toHaveProperty("type", "vector");
                expect(fields1[0]).toHaveProperty("path", "field1_embeddings");
                expect(fields1[1]).toHaveProperty("type", "filter");
                expect(fields1[1]).toHaveProperty("path", "age");
                // Validate structured content
                const structuredContent = response.structuredContent as CollectionIndexesOutput;
                expect(structuredContent.classicIndexes).toHaveLength(1); // _id_
                expect(structuredContent.searchIndexes).toHaveLength(2);
                expect(structuredContent.classicIndexesCount).toBe(1);
                expect(structuredContent.searchIndexesCount).toBe(2);
                // Verify structured content matches what we parsed from content
                const vectorIndex = structuredContent.searchIndexes.find((idx) => idx.name === "my-vector-index");
                expectDefined(vectorIndex);
                expect(vectorIndex.type).toBe("vectorSearch");
                const mixedIndex = structuredContent.searchIndexes.find((idx) => idx.name === "my-mixed-index");
                expectDefined(mixedIndex);
                expect(mixedIndex.type).toBe("vectorSearch");
            });
            it(
                "returns the list of existing indexes and detects if they are queryable",
                { timeout: SEARCH_TIMEOUT },
                async () => {
                    await waitUntilSearchIndexIsQueryable({ collection: collection, searchIndex: "my-vector-index" });
                    await waitUntilSearchIndexIsQueryable({ collection: collection, searchIndex: "my-mixed-index" });
                    const response = await integration.mcpClient().callTool({
                        name: "collection-indexes",
                        arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
                    });
                    const elements = getResponseElements(response.content);
                    const indexDefinitions = getIndexesFromContent(elements[3]?.text) as {
                        name: string;
                    }[];
                    const vectorIndexDefinition = indexDefinitions.find((def) => def.name === "my-vector-index");
                    expect(vectorIndexDefinition).toHaveProperty("queryable", true);
                    expect(vectorIndexDefinition).toHaveProperty("status", "READY");
                    const mixedIndexDefinition = indexDefinitions.find((def) => def.name === "my-mixed-index");
                    expect(mixedIndexDefinition).toHaveProperty("queryable", true);
                    expect(mixedIndexDefinition).toHaveProperty("status", "READY");
                }
            );
        });
        describe("when there are Atlas search indexes", () => {
            beforeEach(async () => {
                await collection.insertOne({ field1: "yay", age: 1 });
                await collection.createSearchIndexes([
                    { name: "my-search-index", definition: { mappings: { dynamic: true } }, type: "search" },
                ]);
            });
            it("returns them alongside the regular indexes", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "collection-indexes",
                    arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
                });
                const elements = getResponseElements(response.content);
                expect(elements).toHaveLength(4);
                // Expect 1 regular index - _id_
                expect(elements[0]?.text).toContain(`Found 1 classic indexes in the requested collection:`);
                expect(elements[2]?.text).toContain(
                    `Found 1 search and vector search indexes in the requested collection:`
                );
                const indexDefinitions = getIndexesFromContent(elements[3]?.text) as {
                    name: string;
                    type: string;
                    latestDefinition: unknown;
                }[];
                expect(indexDefinitions).toHaveLength(1);
                expect(indexDefinitions[0]).toHaveProperty("name", "my-search-index");
                expect(indexDefinitions[0]).toHaveProperty("type", "search");
                expect(indexDefinitions[0]).toHaveProperty("latestDefinition", {
                    mappings: { dynamic: true, fields: {} },
                });
            });
        });
    },
    config: {
        downloadOptions: { search: true },
    },
});
describeWithMongoDB({
    name: "collection-indexes tool with support for auto-embed indexes",
    fn: (integration) => {
        let collection: Collection;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            collection = integration.mongoClient().db(integration.randomDbName()).collection("foo");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            await collection.insertMany([
                {
                    plot: "A really bad alien movie.",
                },
                {
                    plot: "A movie about delicious pizza.",
                },
            ]);
            await collection.createSearchIndexes([
                {
                    type: "vectorSearch",
                    name: "my-auto-embed-index",
                    definition: {
                        fields: [{ type: "autoEmbed", path: "plot", model: "voyage-4-large", modality: "text" }],
                    },
                },
                {
                    name: "my-mixed-index",
                    definition: {
                        fields: [
                            {
                                type: "vector",
                                path: "field1_embeddings",
                                numDimensions: 4,
                                similarity: "euclidean",
                            },
                            { type: "filter", path: "age" },
                        ],
                    },
                    type: "vectorSearch",
                },
            ]);
        });
        it("returns the list of indexes including auto-embed indexes", { timeout: SEARCH_TIMEOUT }, async () => {
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
            });
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(4);
            // Expect 1 regular index - _id_
            expect(elements[0]?.text).toContain(`Found 1 classic indexes in the requested collection:`);
            expect(elements[2]?.text).toContain(
                `Found 2 search and vector search indexes in the requested collection:`
            );
            const indexDefinitions = getIndexesFromContent(elements[3]?.text) as {
                name: string;
                type: string;
                latestDefinition: {
                    fields: unknown[];
                };
            }[];
            expect(indexDefinitions).toHaveLength(2);
            const vectorIndexDefinition = indexDefinitions.find((def) => def.name === "my-auto-embed-index");
            expectDefined(vectorIndexDefinition);
            expect(vectorIndexDefinition).toHaveProperty("name", "my-auto-embed-index");
            expect(vectorIndexDefinition).toHaveProperty("type", "vectorSearch");
            const fields0 = vectorIndexDefinition.latestDefinition.fields;
            expect(fields0).toHaveLength(1);
            expect(fields0[0]).toHaveProperty("type", "autoEmbed");
            expect(fields0[0]).toHaveProperty("path", "plot");
            expect(fields0[0]).toHaveProperty("model", "voyage-4-large");
            expect(fields0[0]).toHaveProperty("modality", "text");
            const mixedIndexDefinition = indexDefinitions.find((def) => def.name === "my-mixed-index");
            expectDefined(mixedIndexDefinition);
            expect(mixedIndexDefinition).toHaveProperty("name", "my-mixed-index");
            expect(mixedIndexDefinition).toHaveProperty("type", "vectorSearch");
            const fields1 = mixedIndexDefinition.latestDefinition.fields;
            expectDefined(fields1);
            expect(fields1).toHaveLength(2);
            expect(fields1[0]).toHaveProperty("type", "vector");
            expect(fields1[0]).toHaveProperty("path", "field1_embeddings");
            expect(fields1[1]).toHaveProperty("type", "filter");
            expect(fields1[1]).toHaveProperty("path", "age");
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
describeWithMongoDB({
    name: "collectionIndexes tool with search support but without voyage API key",
    fn: (integration) => {
        let collection: Collection;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            collection = integration.mongoClient().db(integration.randomDbName()).collection("foo");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            await collection.insertOne({ field1: "yay", age: 1 });
            await collection.createSearchIndexes([
                {
                    name: "my-vector-index",
                    definition: {
                        fields: [{ type: "vector", path: "field1_embeddings", numDimensions: 4, similarity: "cosine" }],
                    },
                    type: "vectorSearch",
                },
            ]);
        });
        it("returns search indexes when the cluster supports search", async () => {
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "foo" },
            });
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(4);
            // Expect 1 regular index - _id_
            expect(elements[0]?.text).toContain(`Found 1 classic indexes in the requested collection`);
            expect(elements[2]?.text).toContain(`Found 1 search and vector search indexes in the requested collection`);
        });
    },
    config: {
        downloadOptions: { search: true },
    },
});
const INDEXES_ROOT_USER = { username: "root", password: "rootpw" };
const INDEXES_RESTRICTED_USER = { username: "indexesonly", password: "indexesonlypw" };
describeWithMongoDB({
    name: "collection-indexes tool for a user who cannot list search indexes",
    fn: (integration) => {
        beforeEach(async () => {
            const db = integration.mongoClient().db(integration.randomDbName());
            await db.collection("people").createIndex({ name: 1 });
            // A role that can list classic indexes but lacks the listSearchIndexes action.
            const admin = integration.mongoClient().db("admin");
            const roleName = `indexesOnly_${integration.randomDbName()}`;
            await admin.command({
                createRole: roleName,
                privileges: [
                    {
                        resource: { db: integration.randomDbName(), collection: "" },
                        actions: ["find", "listCollections", "listIndexes"],
                    },
                ],
                roles: [],
            });
            await admin.command({ dropUser: INDEXES_RESTRICTED_USER.username }).catch(() => {});
            await admin.command({
                createUser: INDEXES_RESTRICTED_USER.username,
                pwd: INDEXES_RESTRICTED_USER.password,
                roles: [{ role: roleName, db: "admin" }],
            });
        });
        it("returns the classic indexes and explains why search indexes are missing", async () => {
            const connectResponse = await integration.mcpClient().callTool({
                name: "connect",
                arguments: {
                    connectionString: integration.connectionStringForUser({
                        ...INDEXES_RESTRICTED_USER,
                        authSource: "admin",
                        defaultDatabase: integration.randomDbName(),
                    }),
                },
            });
            const connectionId = (connectResponse.structuredContent as { connectionId: string }).connectionId;
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "people" },
            });
            expect(response.isError).toBeFalsy();
            const elements = getResponseElements(response.content);
            expect(elements).toHaveLength(3);
            expect(elements[0]?.text).toEqual("Found 2 classic indexes in the requested collection:");
            expect(elements[2]?.text).toContain(
                "Only classic indexes are shown: search indexes could not be listed because the current user lacks the listSearchIndexes privilege on the collection"
            );
            const structuredContent = response.structuredContent as CollectionIndexesOutput;
            expect(structuredContent.classicIndexes).toEqual([
                { name: "_id_", key: { _id: 1 } },
                { name: "name_1", key: { name: 1 } },
            ]);
            expect(structuredContent.searchIndexes).toEqual([]);
            expect(structuredContent.searchIndexesCount).toBe(0);
        });
        it("still fails on errors other than missing privileges", async () => {
            const entry = await integration.mcpServer().connectionRegistry.connect({
                settings: { connectionString: integration.connectionString() },
            });
            if (entry.state.tag !== "connected") {
                throw new Error(`Expected state 'connected', got '${entry.state.tag}'`);
            }
            vi.spyOn(entry.state.serviceProvider, "getSearchIndexes").mockRejectedValue(
                new MongoServerError({ message: "search backend unavailable", code: 1, codeName: "InternalError" })
            );
            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: {
                    connectionId: entry.connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                },
            });
            expect(response.isError).toBe(true);
            expect(getResponseContent(response.content)).toContain("search backend unavailable");
        });
    },
    config: {
        downloadOptions: {
            runner: true,
            downloadOptions: { enterprise: false },
            serverArgs: [],
            users: [{ ...INDEXES_ROOT_USER, roles: [{ role: "root", db: "admin" }] }],
        },
    },
});

// On MongoDB 8.0, $listSearchIndexes cannot run against a view that has stages of its own.
describeWithMongoDB({
    name: "collection-indexes tool for a view with its own stages (MongoDB 8.0)",
    fn: (integration) => {
        it("returns the view information instead of failing", async () => {
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            const db = integration.mongoClient().db(integration.randomDbName());
            await db.collection("src").insertOne({ a: 1 });
            await db.createCollection("v", { viewOn: "src", pipeline: [{ $addFields: { b: 1 } }] });
            const connectionId = await integration.connectMcpClient();

            const response = await integration.mcpClient().callTool({
                name: "collection-indexes",
                arguments: { connectionId, database: integration.randomDbName(), collection: "v" },
            });

            expect(response.isError).toBeFalsy();
            const elements = getResponseElements(response.content);
            expect(elements[0]?.text).toContain('"v" is a view: views have no classic indexes of their own.');
            const failure = elements.find((element) => element.text.includes("Search indexes of this view could not"));
            expect(failure?.text).not.toContain("privilege");
            expect(elements.map((element) => element.text).join("\n")).toContain(
                "$listSearchIndexes is only valid as the first stage in a pipeline"
            );
            const structured = response.structuredContent as CollectionIndexesOutput;
            expect(structured.viewOn).toBe("src");
            expect(structured.classicIndexes).toEqual([]);
            expect(structured.searchIndexes).toEqual([]);
        });
    },
    config: { downloadOptions: { search: true, image: "mongodb/mongodb-atlas-local:8.0" } },
});
