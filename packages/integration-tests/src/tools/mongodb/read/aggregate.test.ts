import {
    connect,
    databaseCollectionParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    getResponseContent,
    defaultTestConfig,
    expectDefined,
} from "../../../integrationHelpers.js";
import { ConnectionEntry } from "@mongodb-js/mcp-tools-mongodb";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import {
    createVectorSearchIndexAndWait,
    describeWithMongoDB,
    getDocsFromUntrustedContent,
    validateAutoConnectBehavior,
    waitUntilSearchIndexIsQueryable,
    waitUntilSearchIsReady,
    type MongoDBIntegrationTestCase,
} from "../../../mongodbHelpers.js";
import * as constants from "../../../../../tools-mongodb/dist/helpers/constants.js";
import { freshInsertDocuments } from "./helpers.js";
import { BSON } from "bson";
import { DOCUMENT_EMBEDDINGS } from "./vyai/embeddings.js";
import type { TelemetryToolEvent as ToolEvent } from "@mongodb-js/mcp-atlas-telemetry";
import type { Client } from "@modelcontextprotocol/client";
import { pipelineDescriptionWithVectorSearch } from "@mongodb-js/mcp-tools-mongodb";
import { MongoServerError, type Collection } from "mongodb";
import type { CursorLimitKey } from "@mongodb-js/mcp-tools-mongodb";
import { createMockElicitInput } from "@mongodb-js/mcp-test-utils";
type AggregateToolResponse = Awaited<ReturnType<Client["callTool"]>>;
function expectAggregateStructuredContent(
    response: AggregateToolResponse,
    {
        count,
        appliedLimits,
    }: {
        count?: number;
        appliedLimits?: CursorLimitKey[];
    } = {}
): void {
    const expectedStructuredContent: Record<string, unknown> = {};
    if (count !== undefined) {
        expectedStructuredContent.count = count;
    }
    if (appliedLimits !== undefined) {
        expectedStructuredContent.appliedLimits = appliedLimits;
    }
    expect(response.structuredContent).toMatchObject(expectedStructuredContent);
    if (count === undefined) {
        expect(response.structuredContent).toEqual(expect.objectContaining({ count: "indeterminate" }));
    }
}
describeWithMongoDB({
    name: "aggregate tool",
    fn: (integration) => {
        afterEach(() => {
            integration.mcpServer().userConfig.readOnly = false;
            integration.mcpServer().userConfig.disabledTools = [];
            integration.mcpServer().userConfig.disableServerSideJs = true;
        });
        validateToolMetadata({
            integration,
            name: "aggregate",
            description: "Run an aggregation against a MongoDB collection",
            operationType: "read",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "pipeline",
                    description: pipelineDescriptionWithVectorSearch,
                    type: "array",
                    required: true,
                },
                {
                    name: "responseBytesLimit",
                    description: `The maximum number of bytes to return in the response. This value is capped by the server's configured maximum and cannot be exceeded.`,
                    type: "number",
                    required: false,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "aggregate",
            args: [
                {},
                { database: "test", collection: "foo" },
                { database: "test", pipeline: [] },
                { database: "test", collection: "foo", pipeline: {} },
                { database: "test", collection: [], pipeline: [] },
                { database: 123, collection: "foo", pipeline: [] },
            ],
        });
        it("can run aggregation on non-existent database", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: "non-existent",
                    collection: "people",
                    pipeline: [{ $match: { name: "Peter" } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual("The aggregation resulted in 0 documents.");
            expectAggregateStructuredContent(response, {
                count: 0,
                appliedLimits: [],
            });
        });
        it("can run aggregation on an empty collection", async () => {
            await integration.mongoClient().db(integration.randomDbName()).createCollection("people");
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { name: "Peter" } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual("The aggregation resulted in 0 documents.");
            expectAggregateStructuredContent(response, {
                count: 0,
                appliedLimits: [],
            });
        });
        it("can run aggregation on an existing collection", async () => {
            const mongoClient = integration.mongoClient();
            await mongoClient
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                    { name: "Søren", age: 15 },
                ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gt: 8 } } }, { $sort: { name: -1 } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 2 documents");
            const docs = getDocsFromUntrustedContent(content);
            expect(docs[0]).toEqual(
                expect.objectContaining({
                    _id: expect.any(Object) as object,
                    name: "Søren",
                    age: 15,
                })
            );
            expect(docs[1]).toEqual(
                expect.objectContaining({
                    _id: expect.any(Object) as object,
                    name: "Laura",
                    age: 10,
                })
            );
            expectAggregateStructuredContent(response, {
                count: 2,
                appliedLimits: [],
            });
        });
        it("can run an empty pipeline on an existing collection", async () => {
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 2 documents");
            expect(getDocsFromUntrustedContent(content)).toEqual([
                expect.objectContaining({ name: "Peter", age: 5 }),
                expect.objectContaining({ name: "Laura", age: 10 }),
            ]);
            expectAggregateStructuredContent(response, {
                count: 2,
                appliedLimits: [],
            });
        });
        it("can not run $out stages in readOnly mode", async () => {
            const connectionId = await integration.connectMcpClient();
            integration.mcpServer().userConfig.readOnly = true;
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $out: "outpeople" }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual(
                "Error running aggregate: In readOnly mode you can not run pipelines with $out or $merge stages."
            );
            expect(response.structuredContent).toBeUndefined();
        });
        it("can not run $merge stages in readOnly mode", async () => {
            const connectionId = await integration.connectMcpClient();
            integration.mcpServer().userConfig.readOnly = true;
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $merge: "outpeople" }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual(
                "Error running aggregate: In readOnly mode you can not run pipelines with $out or $merge stages."
            );
            expect(response.structuredContent).toBeUndefined();
        });
        describe("server-side JavaScript operators", () => {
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
            const jsPipelines: {
                name: string;
                pipeline: Record<string, unknown>[];
                operator: string;
                executable: boolean;
            }[] = [
                {
                    name: "$where in a $match stage",
                    pipeline: [{ $match: { $where: "function() { return this.age > 8; }" } }],
                    operator: "$where",
                    // $where is not supported inside an aggregation $match stage by the
                    // server, so we only validate that our guard rejects it first.
                    executable: false,
                },
                {
                    name: "$function in a $project stage",
                    pipeline: [
                        {
                            $project: {
                                doubled: {
                                    $function: {
                                        body: "function(age) { return age * 2; }",
                                        args: ["$age"],
                                        lang: "js",
                                    },
                                },
                            },
                        },
                    ],
                    operator: "$function",
                    executable: true,
                },
                {
                    name: "$accumulator in a $group stage",
                    pipeline: [
                        {
                            $group: {
                                _id: null,
                                total: {
                                    $accumulator: {
                                        init: "function() { return 0; }",
                                        accumulate: "function(state, age) { return state + age; }",
                                        accumulateArgs: ["$age"],
                                        merge: "function(a, b) { return a + b; }",
                                        lang: "js",
                                    },
                                },
                            },
                        },
                    ],
                    operator: "$accumulator",
                    executable: true,
                },
            ];
            for (const { name, pipeline, operator, executable } of jsPipelines) {
                for (const jsDisabled of [true, false]) {
                    // The server can't execute some operators even when JS is enabled,
                    // so there's nothing meaningful to assert for the "allowed" case.
                    if (!jsDisabled && !executable) {
                        continue;
                    }
                    it(`${jsDisabled ? "rejects" : "allows"} pipelines using ${name} when disableServerSideJs is ${jsDisabled}`, async () => {
                        integration.mcpServer().userConfig.disableServerSideJs = jsDisabled;
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "aggregate",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "people",
                                pipeline,
                            },
                        });
                        const content = getResponseContent(response);
                        if (jsDisabled) {
                            expect(content).toContain(`The "${operator}" operator is not allowed.`);
                        } else {
                            expect(content).not.toContain("server-side JavaScript operators");
                            expect(content).toContain("The aggregation resulted in");
                        }
                    });
                }
            }
        });
        it("can run $limit stages with a small number", async () => {
            const mongoClient = integration.mongoClient();
            await mongoClient
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                    { name: "Søren", age: 15 },
                ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $limit: 1 }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 1 documents");
            expectAggregateStructuredContent(response, {
                count: 1,
                appliedLimits: [],
            });
        });
        it("can run $out stages in non-readonly mode", async () => {
            const mongoClient = integration.mongoClient();
            await mongoClient
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                    { name: "Søren", age: 15 },
                ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $out: "outpeople" }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual("The aggregation pipeline executed successfully.");
            expectAggregateStructuredContent(response, {
                appliedLimits: [],
            });
            const copiedDocs = await mongoClient
                .db(integration.randomDbName())
                .collection("outpeople")
                .find()
                .toArray();
            expect(copiedDocs).toHaveLength(3);
            expect(copiedDocs.map((doc) => doc.name as string)).toEqual(["Peter", "Laura", "Søren"]);
        });
        it("can run $merge stages in non-readonly mode", async () => {
            const mongoClient = integration.mongoClient();
            await mongoClient
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                    { name: "Søren", age: 15 },
                ]);
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $merge: "mergedpeople" }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toEqual("The aggregation pipeline executed successfully.");
            expectAggregateStructuredContent(response, {
                appliedLimits: [],
            });
            const mergedDocs = await mongoClient
                .db(integration.randomDbName())
                .collection("mergedpeople")
                .find()
                .toArray();
            expect(mergedDocs).toHaveLength(3);
            expect(mergedDocs.map((doc) => doc.name as string)).toEqual(["Peter", "Laura", "Søren"]);
        });
        it("should emit tool event without auto-embedding usage metadata", async () => {
            const mockEmitEvents = vi.spyOn(integration.mcpServer()["telemetry"], "emitEvents");
            vi.spyOn(integration.mcpServer()["telemetry"], "isTelemetryEnabled").mockReturnValue(true);
            const mongoClient = integration.mongoClient();
            await mongoClient
                .db(integration.randomDbName())
                .collection("people")
                .insertMany([
                    { name: "Peter", age: 5 },
                    { name: "Laura", age: 10 },
                    { name: "Søren", age: 15 },
                ]);
            const connectionId = await integration.connectMcpClient();
            await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gt: 8 } } }, { $sort: { name: -1 } }],
                },
            });
            expect(mockEmitEvents).toHaveBeenCalled();
            const emittedEvent = (mockEmitEvents.mock.lastCall?.[0] as ToolEvent[] | undefined)?.[0] as ToolEvent;
            expectDefined(emittedEvent);
            expect(emittedEvent.properties.embeddingsGeneratedBy).toBeUndefined();
        });
        for (const disabledOpType of ["create", "update", "delete"] as const) {
            it(`can not run $out stages when ${disabledOpType} operation is disabled`, async () => {
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.disabledTools = [disabledOpType];
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $out: "outpeople" }],
                    },
                });
                const content = getResponseContent(response);
                expect(content).toEqual(
                    "Error running aggregate: When 'create', 'update', or 'delete' operations are disabled, you can not run pipelines with $out or $merge stages."
                );
            });
            it(`can not run $merge stages when ${disabledOpType} operation is disabled`, async () => {
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.disabledTools = [disabledOpType];
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $merge: "outpeople" }],
                    },
                });
                const content = getResponseContent(response);
                expect(content).toEqual(
                    "Error running aggregate: When 'create', 'update', or 'delete' operations are disabled, you can not run pipelines with $out or $merge stages."
                );
            });
        }
        describe("when getSearchIndexes throws after a successful search capability probe", () => {
            afterEach(() => {
                vi.restoreAllMocks();
            });
            it("should succeed for non-search aggregations", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("people")
                    .insertMany([{ name: "Alice" }, { name: "Bob" }]);
                const connectionId = await connect(integration.mcpClient(), integration.connectionString());
                const entry = await integration.mcpServer().connectionRegistry.peek(connectionId);
                expectDefined(entry);
                vi.spyOn(ConnectionEntry.prototype, "isSearchSupported").mockResolvedValue(true);
                vi.spyOn(entry.getServiceProvider(), "getSearchIndexes").mockRejectedValue(
                    new MongoServerError({ message: "Error connecting to Search Index Management service" })
                );
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $match: { name: "Alice" } }],
                    },
                });
                const content = getResponseContent(response);
                expect(content).toContain("The aggregation resulted in 1 documents");
                const docs = getDocsFromUntrustedContent<{
                    name: string;
                }>(content);
                expect(docs[0]?.name).toBe("Alice");
                expectAggregateStructuredContent(response, {
                    count: 1,
                    appliedLimits: [],
                });
            });
            it("should skip pre-filter validation and let the server decide for $vectorSearch aggregations", async () => {
                const connectionId = await connect(integration.mcpClient(), integration.connectionString());
                const entry = await integration.mcpServer().connectionRegistry.peek(connectionId);
                expectDefined(entry);
                vi.spyOn(ConnectionEntry.prototype, "isSearchSupported").mockResolvedValue(true);
                vi.spyOn(entry.getServiceProvider(), "getSearchIndexes").mockRejectedValue(
                    new MongoServerError({ message: "Error connecting to Search Index Management service" })
                );
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [
                            {
                                $vectorSearch: {
                                    index: "myIndex",
                                    path: "embedding",
                                    queryVector: [1, 2, 3],
                                    numCandidates: 10,
                                    limit: 5,
                                    filter: { category: "electronics" },
                                },
                            },
                        ],
                    },
                });
                const content = getResponseContent(response);
                expect(content).not.toContain("Vector search stage contains filter on fields that are not indexed");
            });
        });
        validateAutoConnectBehavior({
            integration,
            name: "aggregate",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        pipeline: [{ $match: { name: "Liva" } }],
                    },
                    expectedResponse: "The aggregation resulted in 0 documents",
                };
            },
        });
        describe("when counting documents exceed the configured count maxTimeMS", () => {
            beforeEach(async () => {
                await freshInsertDocuments({
                    collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                    count: 1000,
                    documentMapper(index) {
                        return { name: `Person ${index}`, age: index };
                    },
                });
            });
            afterEach(() => {
                vi.resetAllMocks();
                integration.mcpServer().userConfig.aggregationCountTimeoutMs = constants.AGG_COUNT_MAX_TIME_MS_CAP;
            });
            it("should abort count operation and respond with indeterminable count", async () => {
                integration.mcpServer().userConfig.aggregationCountTimeoutMs = 0.1;
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                    },
                });
                const content = getResponseContent(response);
                expect(content).toContain("The aggregation resulted in indeterminable number of documents");
                expect(content).toContain(`Returning 100 documents.`);
                const docs = getDocsFromUntrustedContent(content);
                expect(docs[0]).toEqual(
                    expect.objectContaining({
                        _id: expect.any(Object) as object,
                        name: "Person 999",
                        age: 999,
                    })
                );
                expect(docs[1]).toEqual(
                    expect.objectContaining({
                        _id: expect.any(Object) as object,
                        name: "Person 998",
                        age: 998,
                    })
                );
                expectAggregateStructuredContent(response, {
                    appliedLimits: [],
                });
            });
        });
    },
});
describeWithMongoDB({
    name: "aggregate tool count phase with a connection timeout larger than the count cap",
    fn: (integration) => {
        beforeEach(async () => {
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                count: 1000,
                documentMapper(index) {
                    return { name: `Person ${index}`, age: index };
                },
            });
        });
        it("should still abort the count operation when the connection timeout exceeds the cap", async () => {
            integration.mcpServer().userConfig.aggregationCountTimeoutMs = 0.1;
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in indeterminable number of documents");
            expect(content).toContain(`Returning 100 documents.`);
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, timeoutMs: 60000 }),
    },
});
/** The message of the first elicitation request the client received. */
function elicitedMessage(mockElicitInput: ReturnType<typeof createMockElicitInput>): string {
    const [request] = mockElicitInput.mock.mock.calls[0] as unknown as [
        {
            message: string;
        },
    ];
    return request.message;
}
describe("aggregate tool write stage confirmation", () => {
    const mockElicitInput = createMockElicitInput();
    describeWithMongoDB({
        name: "with a client that supports elicitation",
        fn: (integration) => {
            beforeEach(async () => {
                mockElicitInput.clear();
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("people")
                    .insertMany([
                        { name: "Peter", age: 5 },
                        { name: "Laura", age: 10 },
                    ]);
            });
            it("asks the user to confirm a $out stage, naming the collection it replaces", async () => {
                mockElicitInput.confirmYes();
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $out: "outpeople" }],
                    },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                const message = elicitedMessage(mockElicitInput);
                expect(message).toContain("`$out`");
                expect(message).toContain(`\`${integration.randomDbName()}.outpeople\``);
                expect(response.isError).toBeUndefined();
                const copied = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("outpeople")
                    .find()
                    .toArray();
                expect(copied).toHaveLength(2);
            });
            it("asks the user to confirm a $merge stage, naming the collection it writes into", async () => {
                mockElicitInput.confirmYes();
                const connectionId = await integration.connectMcpClient();
                await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $merge: { into: "mergedpeople", whenMatched: "replace" } }],
                    },
                });
                expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                const message = elicitedMessage(mockElicitInput);
                expect(message).toContain("`$merge`");
                expect(message).toContain(`\`${integration.randomDbName()}.mergedpeople\``);
                expect(message).toContain("whenMatched: replace");
            });
            it("does not write anything when the user declines", async () => {
                mockElicitInput.confirmNo();
                const connectionId = await integration.connectMcpClient();
                const observe = vi
                    .spyOn(integration.mcpServer().metrics.get("toolExecutionDuration"), "observe")
                    .mockClear();
                const emitEvents = vi.spyOn(integration.mcpServer().telemetry, "emitEvents").mockClear();
                vi.spyOn(integration.mcpServer().telemetry, "isTelemetryEnabled").mockReturnValue(true);
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $out: "declinedpeople" }],
                    },
                });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response)).toBe(
                    "User did not confirm the write stages of the aggregation pipeline so the aggregation was not performed."
                );
                expect(observe).toHaveBeenCalledTimes(1);
                expect(observe).toHaveBeenCalledWith(
                    {
                        tool_name: "aggregate",
                        category: "mongodb",
                        status: "declined",
                        operation_type: "read",
                    },
                    expect.any(Number)
                );
                expect(emitEvents.mock.lastCall?.[0]).toMatchObject([
                    { properties: { command: "aggregate", result: "declined" } },
                ]);
                const collections = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .listCollections({ name: "declinedpeople" })
                    .toArray();
                expect(collections).toHaveLength(0);
            });
            it("records a failing confirmed write pipeline as an error rather than a decline", async () => {
                mockElicitInput.confirmYes();
                const connectionId = await integration.connectMcpClient();
                const observe = vi
                    .spyOn(integration.mcpServer().metrics.get("toolExecutionDuration"), "observe")
                    .mockClear();
                const emitEvents = vi.spyOn(integration.mcpServer().telemetry, "emitEvents").mockClear();
                vi.spyOn(integration.mcpServer().telemetry, "isTelemetryEnabled").mockReturnValue(true);

                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $project: { value: { $divide: [1, 0] } } }, { $out: "failedpeople" }],
                    },
                });

                expect(response.isError).toBe(true);
                expect(getResponseContent(response)).toContain("divide by zero");
                expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                expect(observe).toHaveBeenCalledTimes(1);
                expect(observe.mock.lastCall?.[0]).toMatchObject({ tool_name: "aggregate", status: "error" });
                expect(observe.mock.lastCall?.[0].error_type).toEqual(expect.any(String));
                expect(emitEvents.mock.lastCall?.[0]).toMatchObject([
                    { properties: { command: "aggregate", result: "failure" } },
                ]);
            });
            it("does not ask for confirmation for a pipeline without write stages", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $match: { name: "Peter" } }],
                    },
                });
                expect(response.isError).toBeUndefined();
                expect(mockElicitInput.mock).not.toHaveBeenCalled();
            });
            it("rejects a write pipeline in readOnly mode without asking for confirmation", async () => {
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.readOnly = true;
                try {
                    const response = await integration.mcpClient().callTool({
                        name: "aggregate",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "people",
                            pipeline: [{ $out: "outpeople" }],
                        },
                    });
                    expect(getResponseContent(response)).toEqual(
                        "Error running aggregate: In readOnly mode you can not run pipelines with $out or $merge stages."
                    );
                    expect(mockElicitInput.mock).not.toHaveBeenCalled();
                } finally {
                    integration.mcpServer().userConfig.readOnly = false;
                }
            });
            it("asks only once, with the tool level message, when the tool is also in confirmationRequiredTools", async () => {
                mockElicitInput.confirmYes();
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.confirmationRequiredTools = ["aggregate"];
                try {
                    await integration.mcpClient().callTool({
                        name: "aggregate",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "people",
                            pipeline: [{ $out: "outpeople" }],
                        },
                    });
                    // Confirming the tool call approves the aggregation as a
                    // whole, so its write stages raise no prompt of their own.
                    expect(mockElicitInput.mock).toHaveBeenCalledTimes(1);
                    expect(elicitedMessage(mockElicitInput)).toContain("You are about to execute the `aggregate` tool");
                } finally {
                    integration.mcpServer().userConfig.confirmationRequiredTools = [];
                }
            });
        },
        config: {
            getUserConfig: () => ({ ...defaultTestConfig, confirmationRequiredTools: [] }),
            getMockElicitationInput: () => mockElicitInput,
        },
    });
    describeWithMongoDB({
        name: "with a client that does not support elicitation",
        fn: (integration) => {
            it("runs a write pipeline without asking for confirmation", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("people")
                    .insertMany([{ name: "Peter", age: 5 }]);
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        pipeline: [{ $out: "outpeople" }],
                    },
                });
                expect(response.isError).toBeUndefined();
                expect(getResponseContent(response)).toEqual("The aggregation pipeline executed successfully.");
            });
        },
        config: {
            getUserConfig: () => ({ ...defaultTestConfig, confirmationRequiredTools: [] }),
        },
    });
});
describeWithMongoDB({
    name: "aggregate tool with configured max documents per query",
    fn: (integration) => {
        beforeEach(async () => {
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                count: 1000,
                documentMapper(index) {
                    return { name: `Person ${index}`, age: index };
                },
            });
        });
        const validateDocs = (docs: unknown[], expectedLength: number): void => {
            expect(docs).toHaveLength(expectedLength);
            const expectedObjects = Array.from({ length: expectedLength }).map((_, idx) => ({
                name: `Person ${999 - idx}`,
                age: 999 - idx,
            }));
            expect(
                (
                    docs as {
                        name: string;
                        age: number;
                    }[]
                ).map((doc) => ({ name: doc.name, age: doc.age }))
            ).toEqual(expectedObjects);
        };
        it("should return documents limited to the configured limit without $limit stage", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { age: -1 } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 990 documents");
            expect(content).toContain(
                `Returning 20 documents while respecting the applied limits of the server's configured maximum number of documents.`
            );
            const docs = getDocsFromUntrustedContent(content);
            validateDocs(docs, 20);
            expectAggregateStructuredContent(response, {
                count: 990,
                appliedLimits: ["config.maxDocumentsPerQuery"],
            });
        });
        it("should return documents limited to the configured limit with $limit stage larger than the configured", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { age: -1 } }, { $limit: 50 }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 50 documents");
            expect(content).toContain(
                `Returning 20 documents while respecting the applied limits of the server's configured maximum number of documents.`
            );
            const docs = getDocsFromUntrustedContent(content);
            validateDocs(docs, 20);
            expectAggregateStructuredContent(response, {
                count: 50,
                appliedLimits: ["config.maxDocumentsPerQuery"],
            });
        });
        it("should return documents limited to the $limit stage when smaller than the configured limit", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { age: -1 } }, { $limit: 5 }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 5 documents");
            const docs = getDocsFromUntrustedContent(content);
            validateDocs(docs, 5);
            expectAggregateStructuredContent(response, {
                count: 5,
                appliedLimits: [],
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, maxDocumentsPerQuery: 20 }),
    },
});
describeWithMongoDB({
    name: "aggregate tool with configured max bytes per query",
    fn: (integration) => {
        it("should return only the documents that could fit in maxBytesPerQuery limit", async () => {
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                count: 1000,
                documentMapper(index) {
                    return { name: `Person ${index}`, age: index };
                },
            });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 990 documents");
            expect(content).toContain(
                `Returning 3 documents while respecting the applied limits of the server's configured maximum number of documents, the server's configured maximum response size.`
            );
            expectAggregateStructuredContent(response, {
                count: 990,
                appliedLimits: ["config.maxDocumentsPerQuery", "config.maxBytesPerQuery"],
            });
        });
        it("should return only the documents that could fit in responseBytesLimit", async () => {
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                count: 1000,
                documentMapper(index) {
                    return { name: `Person ${index}`, age: index };
                },
            });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                    responseBytesLimit: 100,
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 990 documents");
            expect(content).toContain(
                `Returning 1 documents while respecting the applied limits of the server's configured maximum number of documents, the responseBytesLimit parameter.`
            );
            expectAggregateStructuredContent(response, {
                count: 990,
                appliedLimits: ["config.maxDocumentsPerQuery", "tool.responseBytesLimit"],
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, maxBytesPerQuery: 200 }),
    },
});
describe("aggregate tool export hint in the applied-limits message", () => {
    // A tiny responseBytesLimit guarantees the result is truncated so the
    // applied-limits portion of the message is always present.
    const truncatingArgs = { responseBytesLimit: 100 };
    const appliedLimitsSnippet = "while respecting the applied limits of";
    const exportHintSnippet = `use the "export" tool`;
    const callAggregate = async (integration: MongoDBIntegrationTestCase): Promise<string> => {
        await freshInsertDocuments({
            collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
            count: 1000,
            documentMapper(index) {
                return { name: `Person ${index}`, age: index };
            },
        });
        const connectionId = await integration.connectMcpClient();
        const response = await integration.mcpClient().callTool({
            name: "aggregate",
            arguments: {
                connectionId,
                database: integration.randomDbName(),
                collection: "people",
                pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                ...truncatingArgs,
            },
        });
        return getResponseContent(response);
    };
    describeWithMongoDB({
        name: "when the export tool is available",
        fn: (integration) => {
            it("points to the export tool for retrieving the full result set", async () => {
                const content = await callAggregate(integration);
                expect(content).toContain(appliedLimitsSnippet);
                expect(content).toContain(exportHintSnippet);
            });
        },
        config: {
            getUserConfig: () => ({ ...defaultTestConfig }),
        },
    });
    describeWithMongoDB({
        name: "when the export tool is disabled (e.g. remote deployment)",
        fn: (integration) => {
            it("reports the applied limits without referencing the export tool", async () => {
                const content = await callAggregate(integration);
                expect(content).toContain(appliedLimitsSnippet);
                expect(content).not.toContain(exportHintSnippet);
            });
        },
        config: {
            getUserConfig: () => ({ ...defaultTestConfig, disabledTools: ["export"] }),
        },
    });
});
describeWithMongoDB({
    name: "aggregate tool with disabled max documents and max bytes per query",
    fn: (integration) => {
        it("should return all the documents that could fit in responseBytesLimit", async () => {
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("people"),
                count: 1000,
                documentMapper(index) {
                    return { name: `Person ${index}`, age: index };
                },
            });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    pipeline: [{ $match: { age: { $gte: 10 } } }, { $sort: { name: -1 } }],
                    responseBytesLimit: 1 * 1024 * 1024, // 1MB
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain("The aggregation resulted in 990 documents");
            expectAggregateStructuredContent(response, {
                count: 990,
                appliedLimits: [],
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, maxDocumentsPerQuery: -1, maxBytesPerQuery: -1 }),
    },
});
describeWithMongoDB({
    name: "aggregate tool with atlas search enabled",
    fn: (integration) => {
        beforeEach(async () => {
            await integration.mongoClient().db(integration.randomDbName()).collection("databases").drop();
        });
        afterEach(() => {
            vi.clearAllMocks();
        });
        validateToolMetadata({
            integration,
            name: "aggregate",
            description: "Run an aggregation against a MongoDB collection",
            operationType: "read",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "pipeline",
                    description: pipelineDescriptionWithVectorSearch,
                    type: "array",
                    required: true,
                },
                {
                    name: "responseBytesLimit",
                    description: `The maximum number of bytes to return in the response. This value is capped by the server's configured maximum and cannot be exceeded.`,
                    type: "number",
                    required: false,
                },
            ],
        });
        it("should throw an exception when using an index that does not exist", async () => {
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            const collection = integration.mongoClient().db(integration.randomDbName()).collection("databases");
            await collection.insertOne({ name: "mongodb", description_embedding: [1, 2, 3, 4] });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "databases",
                    pipeline: [
                        {
                            $vectorSearch: {
                                index: "non_existing",
                                path: "description_embedding",
                                queryVector: "example",
                                numCandidates: 10,
                                limit: 10,
                                embeddingParameters: {
                                    model: "voyage-3-large",
                                    outputDimension: "256",
                                },
                            },
                        },
                        {
                            $project: {
                                description_embedding: 0,
                            },
                        },
                    ],
                },
            });
            const responseContent = getResponseContent(response);
            expect(responseContent).toContain(
                `Error running aggregate: Could not find an index with name "non_existing" in namespace "${integration.randomDbName()}.databases".`
            );
        });
        for (const [dataType, embedding] of Object.entries(DOCUMENT_EMBEDDINGS)) {
            for (const similarity of ["euclidean", "cosine", "dotProduct"]) {
                describe(`querying with dataType ${dataType} and similarity ${similarity}`, () => {
                    it(`should be able to return elements from within a vector search query with data type ${dataType}`, async () => {
                        await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                        const collection = integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("databases");
                        await collection.insertOne({ name: "mongodb", description_embedding: embedding });
                        await createVectorSearchIndexAndWait({
                            mongoClient: integration.mongoClient(),
                            database: integration.randomDbName(),
                            collection: "databases",
                            fields: [
                                {
                                    type: "vector",
                                    path: "description_embedding",
                                    numDimensions: 256,
                                    similarity,
                                    quantization: "none",
                                },
                            ],
                        });
                        // now query the index
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "aggregate",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "databases",
                                pipeline: [
                                    {
                                        $vectorSearch: {
                                            index: "default",
                                            path: "description_embedding",
                                            queryVector: embedding,
                                            numCandidates: 10,
                                            limit: 10,
                                            embeddingParameters: {
                                                model: "voyage-3-large",
                                                outputDimension: "256",
                                                outputDType: dataType,
                                            },
                                        },
                                    },
                                    {
                                        $project: {
                                            description_embedding: 0,
                                        },
                                    },
                                ],
                            },
                        });
                        const responseContent = getResponseContent(response);
                        expect(responseContent).toContain("The aggregation resulted in 1 documents.");
                        const untrustedDocs = getDocsFromUntrustedContent<{
                            name: string;
                        }>(responseContent);
                        expect(untrustedDocs).toHaveLength(1);
                        expect(untrustedDocs[0]?.name).toBe("mongodb");
                    });
                    it("should be able to return elements from within a vector search query using binary encoding", async () => {
                        await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                        const collection = integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("databases");
                        await collection.insertOne({
                            name: "mongodb",
                            description_embedding: BSON.Binary.fromFloat32Array(new Float32Array(embedding)),
                        });
                        await createVectorSearchIndexAndWait({
                            mongoClient: integration.mongoClient(),
                            database: integration.randomDbName(),
                            collection: "databases",
                            fields: [
                                {
                                    type: "vector",
                                    path: "description_embedding",
                                    numDimensions: 256,
                                    similarity,
                                    quantization: "none",
                                },
                            ],
                        });
                        // now query the index
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "aggregate",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "databases",
                                pipeline: [
                                    {
                                        $vectorSearch: {
                                            index: "default",
                                            path: "description_embedding",
                                            queryVector: embedding,
                                            numCandidates: 10,
                                            limit: 10,
                                            embeddingParameters: {
                                                model: "voyage-3-large",
                                                outputDimension: "256",
                                                outputDType: dataType,
                                            },
                                        },
                                    },
                                    {
                                        $project: {
                                            description_embedding: 0,
                                        },
                                    },
                                ],
                            },
                        });
                        const responseContent = getResponseContent(response);
                        expect(responseContent).toContain("The aggregation resulted in 1 documents.");
                        const untrustedDocs = getDocsFromUntrustedContent<{
                            name: string;
                        }>(responseContent);
                        expect(untrustedDocs).toHaveLength(1);
                        expect(untrustedDocs[0]?.name).toBe("mongodb");
                    });
                    it("should be able too return elements from within a vector search query using scalar quantization", async () => {
                        await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                        const collection = integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("databases");
                        await collection.insertOne({
                            name: "mongodb",
                            description_embedding: BSON.Binary.fromFloat32Array(new Float32Array(embedding)),
                        });
                        await createVectorSearchIndexAndWait({
                            mongoClient: integration.mongoClient(),
                            database: integration.randomDbName(),
                            collection: "databases",
                            fields: [
                                {
                                    type: "vector",
                                    path: "description_embedding",
                                    numDimensions: 256,
                                    similarity,
                                    quantization: "scalar",
                                },
                            ],
                        });
                        // now query the index
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "aggregate",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "databases",
                                pipeline: [
                                    {
                                        $vectorSearch: {
                                            index: "default",
                                            path: "description_embedding",
                                            queryVector: embedding,
                                            numCandidates: 10,
                                            limit: 10,
                                            embeddingParameters: {
                                                model: "voyage-3-large",
                                                outputDimension: "256",
                                                outputDType: dataType,
                                            },
                                        },
                                    },
                                    {
                                        $project: {
                                            description_embedding: 0,
                                        },
                                    },
                                ],
                            },
                        });
                        const responseContent = getResponseContent(response);
                        expect(responseContent).toContain("The aggregation resulted in 1 documents.");
                        const untrustedDocs = getDocsFromUntrustedContent<{
                            name: string;
                        }>(responseContent);
                        expect(untrustedDocs).toHaveLength(1);
                        expect(untrustedDocs[0]?.name).toBe("mongodb");
                    });
                    it("should be able too return elements from within a vector search query using binary quantization", async () => {
                        await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                        const collection = integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("databases");
                        await collection.insertOne({
                            name: "mongodb",
                            description_embedding: BSON.Binary.fromFloat32Array(new Float32Array(embedding)),
                        });
                        await createVectorSearchIndexAndWait({
                            mongoClient: integration.mongoClient(),
                            database: integration.randomDbName(),
                            collection: "databases",
                            fields: [
                                {
                                    type: "vector",
                                    path: "description_embedding",
                                    numDimensions: 256,
                                    similarity,
                                    quantization: "binary",
                                },
                            ],
                        });
                        // now query the index
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "aggregate",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "databases",
                                pipeline: [
                                    {
                                        $vectorSearch: {
                                            index: "default",
                                            path: "description_embedding",
                                            queryVector: embedding,
                                            numCandidates: 10,
                                            limit: 10,
                                            embeddingParameters: {
                                                model: "voyage-3-large",
                                                outputDimension: "256",
                                                outputDType: dataType,
                                            },
                                        },
                                    },
                                    {
                                        $project: {
                                            description_embedding: 0,
                                        },
                                    },
                                ],
                            },
                        });
                        const responseContent = getResponseContent(response);
                        expect(responseContent).toContain("The aggregation resulted in 1 documents.");
                        const untrustedDocs = getDocsFromUntrustedContent<{
                            name: string;
                        }>(responseContent);
                        expect(untrustedDocs).toHaveLength(1);
                        expect(untrustedDocs[0]?.name).toBe("mongodb");
                    });
                });
            }
        }
    },
    config: {
        getUserConfig: () => ({
            ...defaultTestConfig,
            maxDocumentsPerQuery: -1,
            maxBytesPerQuery: -1,
            indexCheck: true,
        }),
        downloadOptions: { search: true },
    },
});
describeWithMongoDB({
    name: "aggregate tool with abort signal",
    fn: (integration) => {
        let connectionId: string;
        beforeEach(async () => {
            // Insert many documents with complex data to simulate a slow query
            await freshInsertDocuments({
                collection: integration.mongoClient().db(integration.randomDbName()).collection("abort_collection"),
                count: 10000,
                documentMapper: (index) => ({
                    _id: index,
                    description: `Document ${index}`,
                    longText: `This is a very long text field for document ${index} `.repeat(100),
                }),
            });
        });
        const runSlowAggregate = async (
            signal?: AbortSignal
        ): Promise<{
            executionTime: number;
            result?: Awaited<ReturnType<Client["callTool"]>>;
            error?: Error;
        }> => {
            const startTime = performance.now();
            let result: Awaited<ReturnType<Client["callTool"]>> | undefined;
            let error: Error | undefined;
            try {
                result = await integration.mcpClient().callTool(
                    {
                        name: "aggregate",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "abort_collection",
                            pipeline: [
                                // Complex regex matching to slow down the query
                                {
                                    $match: {
                                        longText: { $regex: ".*Document.*very.*long.*text.*", $options: "i" },
                                    },
                                },
                                // Add complex calculations to slow it down further
                                {
                                    $addFields: {
                                        complexCalculation: {
                                            $sum: {
                                                $map: {
                                                    input: { $range: [0, 1000] },
                                                    as: "num",
                                                    in: { $multiply: ["$$num", "$_id"] },
                                                },
                                            },
                                        },
                                    },
                                },
                                // Group and unwind to add more processing
                                {
                                    $group: {
                                        _id: "$_id",
                                        description: { $first: "$description" },
                                        longText: { $first: "$longText" },
                                        complexCalculation: { $first: "$complexCalculation" },
                                    },
                                },
                                { $sort: { complexCalculation: -1 } },
                            ],
                        },
                    },
                    { signal }
                );
            } catch (err: unknown) {
                error = err as Error;
            }
            const executionTime = performance.now() - startTime;
            return {
                result,
                error,
                executionTime,
            };
        };
        it("should abort aggregate operation when signal is triggered immediately", async () => {
            connectionId = await integration.connectMcpClient();
            const abortController = new AbortController();
            const aggregatePromise = runSlowAggregate(abortController.signal);
            // Abort immediately
            abortController.abort();
            const { result, error, executionTime } = await aggregatePromise;
            expect(executionTime).toBeLessThan(25); // Ensure it aborted quickly
            expect(result).toBeUndefined();
            expectDefined(error);
            expect(error.message).toContain("This operation was aborted");
        });
        it("should abort aggregate operation during cursor iteration", async () => {
            connectionId = await integration.connectMcpClient();
            const abortController = new AbortController();
            // Start an aggregation with regex and complex filter that requires scanning many documents
            const aggregatePromise = runSlowAggregate(abortController.signal);
            // Give the cursor a bit of time to start processing, then abort
            setTimeout(() => abortController.abort(), 25);
            const { result, error, executionTime } = await aggregatePromise;
            // Ensure it aborted quickly, but possibly after some processing
            expect(executionTime).toBeGreaterThanOrEqual(25);
            expect(executionTime).toBeLessThan(80);
            expect(result).toBeUndefined();
            expectDefined(error);
            expect(error.message).toContain("This operation was aborted");
        });
        it("should complete successfully when not aborted", async () => {
            connectionId = await integration.connectMcpClient();
            const { result, error, executionTime } = await runSlowAggregate();
            // Complex regex matching and calculations on 10000 docs should take some time
            expect(executionTime).toBeGreaterThan(100);
            expectDefined(result);
            expect(error).toBeUndefined();
            const content = getResponseContent(result);
            expect(content).toContain("The aggregation resulted in");
        });
    },
    config: {
        getUserConfig: () => ({
            ...defaultTestConfig,
            maxDocumentsPerQuery: 10000,
        }),
    },
});
describeWithMongoDB({
    name: "aggregate tool with autoEmbed text support",
    fn: (integration) => {
        let collection: Collection;
        let connectionId: string;
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            collection = integration.mongoClient().db(integration.randomDbName()).collection("movies");
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
            await collection.insertMany([
                {
                    plot: "An alien gets stranded on earth looking for scientist who contacted them.",
                },
                {
                    plot: "Story of a pizza and how they got famous in Naples.",
                },
            ]);
            // Creating the auto-embed index
            await collection.createSearchIndexes([
                {
                    type: "vectorSearch",
                    name: "auto-embed-index",
                    definition: {
                        fields: [{ type: "autoEmbed", path: "plot", model: "voyage-4-large", modality: "text" }],
                    },
                },
            ]);
            // Auto-embed indexes take longer to build because they need to call the voyage API
            // to generate embeddings for the documents. Using a longer timeout (120s).
            await waitUntilSearchIndexIsQueryable({
                collection: collection,
                searchIndex: "auto-embed-index",
                timeout: 120000,
            });
        });
        it("should be able to query autoEmbed text index", { timeout: 130000 }, async () => {
            const response = await integration.mcpClient().callTool({
                name: "aggregate",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "movies",
                    pipeline: [
                        {
                            $vectorSearch: {
                                index: "auto-embed-index",
                                path: "plot",
                                query: { text: "movies about food" },
                                limit: 5,
                                numCandidates: 5,
                            },
                        },
                    ],
                },
            });
            expect(response.isError).toBeUndefined();
            const content = getResponseContent(response);
            expect(content).toContain("Story of a pizza and how they got famous in Naples.");
        });
    },
    config: {
        getUserConfig: () => ({
            ...defaultTestConfig,
            previewFeatures: [],
            maxDocumentsPerQuery: -1,
            maxBytesPerQuery: -1,
            indexCheck: true,
        }),
        downloadOptions: {
            autoEmbed: true,
            mongotPassword: process.env.MDB_MONGOT_PASSWORD as string,
            voyageIndexingKey: process.env.MDB_VOYAGE_API_KEY as string,
            voyageQueryKey: process.env.MDB_VOYAGE_API_KEY as string,
        },
    },
});

describe("aggregate tool errors for search stages on views", () => {
    const callAggregate = async (
        integration: MongoDBIntegrationTestCase,
        collection: string,
        pipeline: Record<string, unknown>[]
    ): Promise<AggregateToolResponse> => {
        const connectionId = await integration.connectMcpClient();
        return await integration.mcpClient().callTool({
            name: "aggregate",
            arguments: { connectionId, database: integration.randomDbName(), collection, pipeline },
        });
    };
    const createView = async (integration: MongoDBIntegrationTestCase): Promise<void> => {
        const db = integration.mongoClient().db(integration.randomDbName());
        await db.collection("src").insertOne({ a: 1 });
        await db.createCollection("v", { viewOn: "src", pipeline: [] });
    };

    // A plain mongod: the tool itself refuses search stages here, so only an error that does not involve one is covered.
    describeWithMongoDB({
        name: "on a deployment without search",
        fn: (integration) => {
            it("leaves an unrelated error on a view unchanged, without a note", async () => {
                await createView(integration);

                const response = await callAggregate(integration, "v", [{ $notAStage: {} }]);

                expect(response.isError).toBe(true);
                expect(response.content).toHaveLength(1);
                expect(getResponseContent(response)).toContain("Unrecognized pipeline stage name: '$notAStage'");
                expect(getResponseContent(response)).not.toContain("The target is a view");
            });
        },
    });

    // A view with a stage of its own: the view's stages are put before $search, which is then no longer first.
    describeWithMongoDB({
        name: "on a deployment with search (MongoDB 8.0)",
        fn: (integration) => {
            const createViewWithStage = async (): Promise<void> => {
                const db = integration.mongoClient().db(integration.randomDbName());
                await db.collection("src").insertOne({ a: 1 });
                await db.createCollection("v", { viewOn: "src", pipeline: [{ $addFields: { b: 1 } }] });
            };
            const searchStage = { $search: { index: "default", text: { query: "x", path: "a" } } };
            const vectorSearchStage = {
                $vectorSearch: { index: "vec", path: "e", queryVector: [0.1, 0.2], numCandidates: 5, limit: 1 },
            };

            const searchMetaStage = { $searchMeta: { index: "default", text: { query: "x", path: "a" } } };
            const listSearchIndexesStage = { $listSearchIndexes: {} };

            it.each([
                ["$search", searchStage],
                ["$searchMeta", searchMetaStage],
                ["$vectorSearch", vectorSearchStage],
                ["$listSearchIndexes", listSearchIndexesStage],
            ])("adds a note with the view's source when %s cannot run on a view", async (_name, stage) => {
                await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                await createViewWithStage();

                const response = await callAggregate(integration, "v", [stage]);
                expect(response.isError).toBe(true);
                const content = response.content as { type: string; text: string }[];
                expect(content[0]?.text).toContain("is only valid as the first stage in a pipeline");
                expect(content[1]?.text).toBe(
                    "The target is a view. On MongoDB 8.0, $search, $searchMeta, $vectorSearch and $listSearchIndexes cannot run against a view that has stages of its own; on MongoDB 8.1+ they can. The view's source is given below."
                );
                expect(content[2]?.text).toContain('{"view":"v","viewOn":"src"}');
            });

            it("adds no note when the search stage is not the first stage", async () => {
                await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                await createViewWithStage();

                const response = await callAggregate(integration, "v", [{ $match: {} }, searchStage]);
                expect(getResponseContent(response)).not.toContain("The target is a view");
            });

            it("adds no note when the target is a collection", async () => {
                await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                await createViewWithStage();

                const response = await callAggregate(integration, "src", [searchStage]);
                expect(getResponseContent(response)).not.toContain("The target is a view");
            });
        },
        config: { downloadOptions: { search: true, image: "mongodb/mongodb-atlas-local:8.0" } },
    });

    // 8.1+ runs search stages on views, so there the same error has another cause and no note is added.
    describeWithMongoDB({
        name: "on a deployment with search (MongoDB 8.3)",
        fn: (integration) => {
            it("returns the server error without a note for a second $search on a view", async () => {
                await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
                const db = integration.mongoClient().db(integration.randomDbName());
                await db.collection("src").insertOne({ a: 1 });
                await db.createCollection("v", { viewOn: "src", pipeline: [{ $addFields: { b: 1 } }] });
                const searchStage = { $search: { index: "default", text: { query: "x", path: "a" } } };

                const single = await callAggregate(integration, "v", [searchStage]);
                expect(single.isError).toBeFalsy();

                const response = await callAggregate(integration, "v", [searchStage, searchStage]);
                expect(response.isError).toBe(true);
                expect(response.content).toHaveLength(1);
                expect(getResponseContent(response)).toContain("is only valid as the first stage in a pipeline");
            });
        },
        config: { downloadOptions: { search: true, image: "mongodb/mongodb-atlas-local:8.3" } },
    });
});
