import {
    databaseCollectionParameters,
    defaultTestConfig,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    getResponseElements,
    getResponseContent,
} from "../../../integrationHelpers.js";
import {
    describeWithMongoDB,
    validateAutoConnectBehavior,
    type MongoDBIntegrationTestCase,
} from "../../../mongodbHelpers.js";
import { pipelineDescriptionWithVectorSearch, type ExplainOutput } from "@mongodb-js/mcp-tools-mongodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
describeWithMongoDB({
    name: "explain tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "explain",
            description:
                "Returns statistics describing the execution of the winning plan chosen by the query optimizer for the evaluated method. Pipelines with $out or $merge stages are not accepted, because explain never writes.",
            operationType: "read",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "method",
                    description: "The method and its arguments to run",
                    type: "array",
                    required: true,
                },
                {
                    name: "verbosity",
                    description:
                        "The verbosity of the explain plan, defaults to queryPlanner. If the user wants to know how fast is a query in execution time, use executionStats. It supports all verbosities as defined in the MongoDB Driver.",
                    type: "string",
                    required: false,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "explain",
            args: [
                {},
                { database: 123, collection: "bar", method: [{ name: "find", arguments: {} }] },
                { database: "test", collection: true, method: [{ name: "find", arguments: {} }] },
                { database: "test", collection: "bar", method: [{ name: "dnif", arguments: {} }] },
                { database: "test", collection: "bar", method: "find" },
                { database: "test", collection: "bar", method: { name: "find", arguments: {} } },
                { connectionId: "test", database: "test", collection: "bar", method: [] },
                {
                    connectionId: "test",
                    database: "test",
                    collection: "bar",
                    method: [
                        { name: "find", arguments: {} },
                        { name: "count", arguments: {} },
                    ],
                },
            ],
        });
        const testCases = [
            {
                method: "aggregate",
                arguments: { pipeline: [{ $match: { name: "Peter" } }] },
            },
            {
                method: "find",
                arguments: { filter: { name: "Peter" } },
            },
            {
                method: "count",
                arguments: {
                    query: { name: "Peter" },
                },
            },
        ];
        for (const testType of ["database", "collection"] as const) {
            describe(`with non-existing ${testType}`, () => {
                for (const testCase of testCases) {
                    it(`should return the explain plan for "queryPlanner" verbosity for ${testCase.method}`, async () => {
                        if (testType === "database") {
                            const { databases } = await integration.mongoClient().db("").admin().listDatabases();
                            expect(databases.find((db) => db.name === integration.randomDbName())).toBeUndefined();
                        } else if (testType === "collection") {
                            await integration
                                .mongoClient()
                                .db(integration.randomDbName())
                                .createCollection("some-collection");
                            const collections = await integration
                                .mongoClient()
                                .db(integration.randomDbName())
                                .listCollections()
                                .toArray();
                            expect(collections.find((collection) => collection.name === "coll1")).toBeUndefined();
                        }
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "explain",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "coll1",
                                method: [
                                    {
                                        name: testCase.method,
                                        arguments: testCase.arguments,
                                    },
                                ],
                            },
                        });
                        const content = getResponseElements(response.content);
                        expect(content).toHaveLength(2);
                        expect(content[0]?.text).toEqual(
                            `Here is some information about the winning plan chosen by the query optimizer for running the given \`${testCase.method}\` operation on the requested namespace. The execution plan was run with the following verbosity: "queryPlanner". This information can be used to understand how the query was executed and to optimize the query performance.`
                        );
                        expect(content[1]?.text).toContain("queryPlanner");
                        expect(content[1]?.text).toContain("winningPlan");
                        expect(content[1]?.text).not.toContain("executionStats");
                        // Validate structured content
                        const structuredContent = response.structuredContent as ExplainOutput;
                        expect(structuredContent.method).toBe(testCase.method);
                        expect(structuredContent.verbosity).toBe("queryPlanner");
                        expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
                        expect(structuredContent.explainResult).toHaveProperty("command");
                    });
                    it(`should return the explain plan for "executionStats" verbosity for ${testCase.method}`, async () => {
                        if (testType === "database") {
                            const { databases } = await integration.mongoClient().db("").admin().listDatabases();
                            expect(databases.find((db) => db.name === integration.randomDbName())).toBeUndefined();
                        } else if (testType === "collection") {
                            await integration
                                .mongoClient()
                                .db(integration.randomDbName())
                                .createCollection("some-collection");
                            const collections = await integration
                                .mongoClient()
                                .db(integration.randomDbName())
                                .listCollections()
                                .toArray();
                            expect(collections.find((collection) => collection.name === "coll1")).toBeUndefined();
                        }
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "explain",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "coll1",
                                method: [
                                    {
                                        name: testCase.method,
                                        arguments: testCase.arguments,
                                    },
                                ],
                                verbosity: "executionStats",
                            },
                        });
                        const content = getResponseElements(response.content);
                        expect(content).toHaveLength(2);
                        expect(content[0]?.text).toEqual(
                            `Here is some information about the winning plan chosen by the query optimizer for running the given \`${testCase.method}\` operation on the requested namespace. The execution plan was run with the following verbosity: "executionStats". This information can be used to understand how the query was executed and to optimize the query performance.`
                        );
                        expect(content[1]?.text).toContain("queryPlanner");
                        expect(content[1]?.text).toContain("winningPlan");
                        expect(content[1]?.text).toContain("executionStats");
                        // Validate structured content
                        const structuredContent = response.structuredContent as ExplainOutput;
                        expect(structuredContent.method).toBe(testCase.method);
                        expect(structuredContent.verbosity).toBe("executionStats");
                        expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
                        expect(structuredContent.explainResult).toHaveProperty("executionStats");
                    });
                }
            });
        }
        describe("with existing database and collection", () => {
            for (const indexed of [true, false] as const) {
                describe(`with ${indexed ? "an index" : "no index"}`, () => {
                    beforeEach(async () => {
                        await integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .collection("people")
                            .insertMany([{ name: "Alice" }, { name: "Bob" }, { name: "Charlie" }]);
                        if (indexed) {
                            await integration
                                .mongoClient()
                                .db(integration.randomDbName())
                                .collection("people")
                                .createIndex({ name: 1 });
                        }
                    });
                    for (const testCase of testCases) {
                        it(`should return the explain plan with verbosity "queryPlanner" for ${testCase.method}`, async () => {
                            const connectionId = await integration.connectMcpClient();
                            const response = await integration.mcpClient().callTool({
                                name: "explain",
                                arguments: {
                                    connectionId,
                                    database: integration.randomDbName(),
                                    collection: "people",
                                    method: [
                                        {
                                            name: testCase.method,
                                            arguments: testCase.arguments,
                                        },
                                    ],
                                },
                            });
                            const content = getResponseElements(response.content);
                            expect(content).toHaveLength(2);
                            expect(content[0]?.text).toEqual(
                                `Here is some information about the winning plan chosen by the query optimizer for running the given \`${testCase.method}\` operation on the requested namespace. The execution plan was run with the following verbosity: "queryPlanner". This information can be used to understand how the query was executed and to optimize the query performance.`
                            );
                            expect(content[1]?.text).toContain("queryPlanner");
                            expect(content[1]?.text).toContain("winningPlan");
                            if (indexed) {
                                if (testCase.method === "count") {
                                    expect(content[1]?.text).toContain("COUNT_SCAN");
                                } else {
                                    expect(content[1]?.text).toContain("IXSCAN");
                                }
                                expect(content[1]?.text).toContain("name_1");
                            } else {
                                expect(content[1]?.text).toContain("COLLSCAN");
                            }
                            // Validate structured content
                            const structuredContent = response.structuredContent as ExplainOutput;
                            expect(structuredContent.method).toBe(testCase.method);
                            expect(structuredContent.verbosity).toBe("queryPlanner");
                            expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
                        });
                    }
                });
            }
            it("should return the explain plan for an empty aggregation pipeline", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("people")
                    .insertMany([{ name: "Alice" }, { name: "Bob" }]);
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "explain",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        method: [{ name: "aggregate", arguments: { pipeline: [] } }],
                    },
                });
                expect(response.isError).toBeFalsy();
                const content = getResponseElements(response.content);
                expect(content).toHaveLength(2);
                expect(content[1]?.text).toContain("COLLSCAN");
                const structuredContent = response.structuredContent as ExplainOutput;
                expect(structuredContent.method).toBe("aggregate");
                expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
            });
            describe("with a regular expression", () => {
                // MongoDB accepts PCRE-only syntax such as an inline `(?i)`, which JavaScript cannot compile.
                const pcrePattern = "^abc(?i)def";
                const regexTestCases = [
                    { method: "find", arguments: { filter: { name: { $regex: pcrePattern } } } },
                    { method: "aggregate", arguments: { pipeline: [{ $match: { name: { $regex: pcrePattern } } }] } },
                    { method: "count", arguments: { query: { name: { $regex: pcrePattern } } } },
                ];

                beforeEach(async () => {
                    await integration
                        .mongoClient()
                        .db(integration.randomDbName())
                        .collection("people")
                        .insertMany([{ name: "abcDEF" }, { name: "xyz" }]);
                });

                for (const testCase of regexTestCases) {
                    it(`should return the explain plan for ${testCase.method} when the regular expression is PCRE-only`, async () => {
                        const connectionId = await integration.connectMcpClient();
                        const response = await integration.mcpClient().callTool({
                            name: "explain",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "people",
                                method: [{ name: testCase.method, arguments: testCase.arguments }],
                            },
                        });

                        expect(response.isError).toBeFalsy();
                        const content = getResponseElements(response.content);
                        expect(content).toHaveLength(2);
                        expect(content[1]?.text).toContain("winningPlan");
                        expect(content[1]?.text).toContain(pcrePattern);
                        const structuredContent = response.structuredContent as ExplainOutput;
                        expect(structuredContent.method).toBe(testCase.method);
                        expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
                    });
                }

                it("should keep the pattern and options of a regular expression in the explained command", async () => {
                    const connectionId = await integration.connectMcpClient();
                    const response = await integration.mcpClient().callTool({
                        name: "explain",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "people",
                            method: [
                                { name: "find", arguments: { filter: { name: { $regex: "abc", $options: "i" } } } },
                            ],
                        },
                    });

                    expect(response.isError).toBeFalsy();
                    const content = getResponseElements(response.content);
                    expect(content[1]?.text).toContain('"pattern":"abc"');
                    expect(content[1]?.text).toContain('"options":"i"');
                });
            });
        });
        validateAutoConnectBehavior({
            integration,
            name: "explain",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        method: [{ name: "find", arguments: {} }],
                    },
                    expectedResponse:
                        "Here is some information about the winning plan chosen by the query optimizer for running the given `find` operation",
                };
            },
        });
    },
});
describeWithMongoDB({
    name: "explain tool with server-side JavaScript operators",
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
        const where = "function() { return this.age > 8; }";
        const jsMethods = [
            { method: "aggregate", arguments: { pipeline: [{ $match: { $where: where } }] } },
            { method: "find", arguments: { filter: { $where: where } } },
            { method: "count", arguments: { query: { $where: where } } },
        ];
        for (const { method, arguments: methodArguments } of jsMethods) {
            for (const jsDisabled of [true, false]) {
                it(`${jsDisabled ? "rejects" : "does not reject"} explaining ${method} using $where when disableServerSideJs is ${jsDisabled}`, async () => {
                    integration.mcpServer().userConfig.disableServerSideJs = jsDisabled;
                    const connectionId = await integration.connectMcpClient();
                    const response = await integration.mcpClient().callTool({
                        name: "explain",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "people",
                            method: [{ name: method, arguments: methodArguments }],
                        },
                    });
                    const content = getResponseContent(response);
                    if (jsDisabled) {
                        expect(content).toContain(`The "$where" operator is not allowed.`);
                    } else {
                        // The guard must not be the one blocking $where once disableServerSideJs is false.
                        expect(content).not.toContain("server-side JavaScript operators");
                        expect(content).not.toContain("operator is not allowed");
                    }
                });
            }
        }
        it("rejects explaining a find whose projection uses $function when disableServerSideJs is true", async () => {
            integration.mcpServer().userConfig.disableServerSideJs = true;
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "explain",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "people",
                    method: [
                        {
                            name: "find",
                            arguments: {
                                filter: {},
                                projection: {
                                    computed: { $function: { body: "function() { return 1; }", args: [], lang: "js" } },
                                },
                            },
                        },
                    ],
                },
            });
            const content = getResponseContent(response);
            expect(content).toContain(`The "$function" operator is not allowed.`);
        });
    },
});
describeWithMongoDB({
    name: "explain tool with write stages",
    fn: (integration) => {
        afterEach(() => {
            integration.mcpServer().userConfig.readOnly = false;
            integration.mcpServer().userConfig.disabledTools = [];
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
        // Explain never executes a $out/$merge stage and rejects such pipelines in every mode. In these
        // modes, the more specific message below takes precedence over the generic explain one, so it
        // stays consistent with what the aggregate tool reports for the same pipeline.
        for (const writeStage of ["$out", "$merge"] as const) {
            it(`rejects explaining aggregations with a ${writeStage} stage in readOnly mode`, async () => {
                integration.mcpServer().userConfig.readOnly = true;
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "explain",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        method: [{ name: "aggregate", arguments: { pipeline: [{ [writeStage]: "outpeople" }] } }],
                        verbosity: "executionStats",
                    },
                });
                const content = getResponseContent(response);
                expect(content).toContain("In readOnly mode you can not run pipelines with $out or $merge stages.");
            });
            it(`rejects explaining aggregations with a ${writeStage} stage when write operations are disabled`, async () => {
                integration.mcpServer().userConfig.disabledTools = ["create"];
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "explain",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        method: [{ name: "aggregate", arguments: { pipeline: [{ [writeStage]: "outpeople" }] } }],
                        verbosity: "executionStats",
                    },
                });
                const content = getResponseContent(response);
                expect(content).toContain(
                    "When 'create', 'update', or 'delete' operations are disabled, you can not run pipelines with $out or $merge stages."
                );
            });
        }
    },
});
describeWithMongoDB({
    name: "explain tool with a write concern on the connection",
    fn: (integration) => {
        // The server rejects any explain that carries a write concern, so a write concern set on the
        // connection string (Atlas strings include `w=majority`) must not leak into the explain command.
        const methods = [
            { name: "aggregate", arguments: { pipeline: [{ $match: { name: "Peter" } }] } },
            { name: "find", arguments: { filter: { name: "Peter" } } },
            { name: "count", arguments: { query: { name: "Peter" } } },
        ] as const;

        // Use the database first so the provider caches a handle with the connection's write concern.
        async function connectWithWriteConcern(w: string): Promise<{ connectionId: string; database: string }> {
            const url = new URL(integration.connectionString());
            url.searchParams.set("w", w);
            const entry = await integration.mcpServer().connectionRegistry.connect({
                settings: { connectionString: url.toString() },
            });
            const database = integration.randomDbName();
            const insert = await integration.mcpClient().callTool({
                name: "insert-many",
                arguments: {
                    connectionId: entry.connectionId,
                    database,
                    collection: "people",
                    documents: [{ name: "Peter" }],
                },
            });
            expect(insert.isError).toBeFalsy();
            return { connectionId: entry.connectionId, database };
        }

        for (const w of ["majority", "1"]) {
            for (const method of methods) {
                it(`should explain ${method.name} when the connection string sets w=${w}`, async () => {
                    const { connectionId, database } = await connectWithWriteConcern(w);

                    const response = await integration.mcpClient().callTool({
                        name: "explain",
                        arguments: { connectionId, database, collection: "people", method: [method] },
                    });

                    expect(response.isError).toBeFalsy();
                    const structuredContent = response.structuredContent as ExplainOutput;
                    expect(structuredContent.method).toBe(method.name);
                    expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
                });
            }
        }

        // Explain never writes, so pipelines with a write stage are rejected up front with an explanation
        // rather than failing later on a write concern error, or implying that explain can write.
        for (const writeStage of ["$out", "$merge"] as const) {
            for (const w of ["majority", "1"]) {
                it(`rejects explaining an aggregate with a ${writeStage} stage when the connection string sets w=${w}`, async () => {
                    const { connectionId, database } = await connectWithWriteConcern(w);
                    const stage = writeStage === "$out" ? { $out: "outpeople" } : { $merge: { into: "outpeople" } };

                    const response = await integration.mcpClient().callTool({
                        name: "explain",
                        arguments: {
                            connectionId,
                            database,
                            collection: "people",
                            method: [
                                { name: "aggregate", arguments: { pipeline: [{ $match: { name: "Peter" } }, stage] } },
                            ],
                        },
                    });

                    expect(response.isError).toBe(true);
                    const content = getResponseContent(response);
                    expect(content).toContain("The explain tool does not accept pipelines with $out or $merge stages");
                    expect(content).not.toContain("writeConcern");
                });
            }
        }
    },
});
describeWithMongoDB({
    name: "explain tool with configured timeoutMs",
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

        const testCases = [
            { method: "aggregate", arguments: { pipeline: [{ $match: { name: "Peter" } }] } },
            { method: "find", arguments: { filter: { name: "Peter" } } },
        ];

        for (const testCase of testCases) {
            it(`should explain ${testCase.method} when the connection's driver options set timeoutMS`, async () => {
                // Mirrors the MMS X.509 path, which supplies driverOptions explicitly.
                const entry = await integration.mcpServer().connectionRegistry.connect({
                    settings: {
                        connectionString: integration.connectionString(),
                        driverOptions: { timeoutMS: 30_000 },
                    },
                });

                const response = await integration.mcpClient().callTool({
                    name: "explain",
                    arguments: {
                        connectionId: entry.connectionId,
                        database: integration.randomDbName(),
                        collection: "people",
                        method: [
                            {
                                name: testCase.method,
                                arguments: testCase.arguments,
                            },
                        ],
                    },
                });

                expect(response.isError).toBeFalsy();
                const structuredContent = response.structuredContent as ExplainOutput;
                expect(structuredContent.method).toBe(testCase.method);
                expect(structuredContent.explainResult).toHaveProperty("queryPlanner");
            });
        }
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, timeoutMs: 10000 }),
    },
});

async function pipelineGuidanceByTool(integration: MongoDBIntegrationTestCase): Promise<Record<string, boolean>> {
    const { tools } = await integration.mcpClient().listTools();
    const fullGuidance = JSON.stringify(pipelineDescriptionWithVectorSearch);
    return Object.fromEntries(
        tools
            .filter((tool) => ["aggregate", "explain", "export"].includes(tool.name))
            .map((tool) => [tool.name, JSON.stringify(tool.inputSchema).includes(fullGuidance)])
    );
}

describeWithMongoDB({
    name: "explain and export pipeline guidance",
    fn: (integration) => {
        it("refers to the aggregate tool instead of repeating its pipeline guidance", async () => {
            expect(await pipelineGuidanceByTool(integration)).toEqual({
                aggregate: true,
                explain: false,
                export: false,
            });
        });
    },
    config: {
        getUserConfig: () => defaultTestConfig,
    },
});

describeWithMongoDB({
    name: "explain and export pipeline guidance with aggregate disabled",
    fn: (integration) => {
        it("includes the full pipeline guidance", async () => {
            expect(await pipelineGuidanceByTool(integration)).toEqual({
                explain: true,
                export: true,
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...defaultTestConfig, disabledTools: ["aggregate"] }),
    },
});
