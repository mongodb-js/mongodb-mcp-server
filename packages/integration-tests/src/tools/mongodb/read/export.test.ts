import path from "path";
import { Long } from "bson";
import fs from "fs/promises";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import {
    databaseCollectionParameters,
    defaultTestConfig,
    expectDefined,
    getResponseContent,
    resourceChangedNotification,
    validateThrowsForInvalidArguments,
    validateToolMetadata,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB } from "../../../mongodbHelpers.js";
import type { UserConfig } from "mongodb-mcp-server";
import { ExportedData } from "@mongodb-js/mcp-cli";
const userConfig: UserConfig = {
    ...defaultTestConfig,
    exportsPath: path.join(path.dirname(defaultTestConfig.exportsPath), `exports-${Date.now()}`),
};
export function contentWithTextResourceURI(
    content: CallToolResult["content"]
): CallToolResult["content"][number] | undefined {
    return content.find((part) => {
        return part.type === "text" && part.text.startsWith(`Data for namespace`);
    });
}
export function contentWithResourceURILink(content: CallToolResult["content"]):
    | {
          uri: string;
      }
    | undefined {
    return content.find((part) => {
        return part.type === "resource_link";
    });
}
export function contentWithExportPath(content: CallToolResult["content"]):
    | {
          text: string;
      }
    | undefined {
    return content
        .filter((part) => part.type === "text")
        .find((part) => {
            return part.text.startsWith(
                `Optionally, when the export is finished, the exported data can also be accessed under path -`
            );
        });
}
describeWithMongoDB({
    name: "export tool",
    fn: (integration) => {
        let connectionId: string;
        validateToolMetadata({
            integration,
            name: "export",
            description: "Export a query or aggregation results in the specified EJSON format.",
            operationType: "read",
            parameters: [
                ...databaseCollectionParameters,
                {
                    name: "exportTitle",
                    description: "A short description to uniquely identify the export.",
                    type: "string",
                    required: true,
                },
                {
                    name: "jsonExportFormat",
                    description: [
                        "The format to be used when exporting collection data as EJSON with default being relaxed.",
                        'relaxed: A string format that emphasizes readability and interoperability at the expense of type preservation. That is, conversion from relaxed format to BSON can lose type information. This deviates from the Extended JSON specification in one way: 64-bit integers that a JavaScript number cannot represent exactly are written as {"$numberLong": "..."} instead of a plain integer.',
                        "canonical: A string format that emphasizes type preservation at the expense of readability and interoperability. That is, conversion from canonical to BSON will generally preserve type information except in certain specific cases.",
                    ].join("\n"),
                    type: "string",
                    required: false,
                },
                {
                    name: "exportTarget",
                    type: "array",
                    description: "The export target along with its arguments.",
                    required: true,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "export",
            args: [
                {},
                { database: 123, collection: "bar" },
                { database: "test", collection: [] },
                { database: "test", collection: "bar", filter: "{ $gt: { foo: 5 } }" },
                { database: "test", collection: "bar", projection: "name" },
                { database: "test", collection: "bar", limit: "10" },
                { database: "test", collection: "bar", sort: [], limit: 10 },
                { connectionId: "test", database: "test", collection: "bar", exportTitle: "t", exportTarget: [] },
                {
                    connectionId: "test",
                    database: "test",
                    collection: "bar",
                    exportTitle: "t",
                    exportTarget: [
                        { name: "find", arguments: {} },
                        { name: "aggregate", arguments: { pipeline: [{ $match: {} }] } },
                    ],
                },
            ],
        });
        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
        });
        afterAll(async () => {
            await fs.rm(userConfig.exportsPath, { recursive: true, force: true });
        });
        it("when provided with incorrect namespace, export should have empty data", async function () {
            const response = await integration.mcpClient().callTool({
                name: "export",
                arguments: {
                    connectionId,
                    database: "non-existent",
                    collection: "foos",
                    exportTitle: "Export for non-existent.foos",
                    exportTarget: [
                        {
                            name: "find",
                            arguments: {
                                filter: {},
                            },
                        },
                    ],
                },
            });
            const content = response.content as CallToolResult["content"];
            const exportURI = contentWithResourceURILink(content)?.uri as string;
            await resourceChangedNotification(integration.mcpClient(), exportURI);
            expect(content).toHaveLength(3);
            expect(contentWithTextResourceURI(content)).toBeDefined();
            expect(contentWithResourceURILink(content)).toBeDefined();
            const localPathPart = contentWithExportPath(content);
            expect(localPathPart).toBeDefined();
            const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
            expect(localPath).toBeDefined();
            expect(await fs.readFile(localPath as string, "utf8")).toEqual("[]");
        });
        describe("with correct namespace", function () {
            beforeEach(async () => {
                const mongoClient = integration.mongoClient();
                await mongoClient
                    .db(integration.randomDbName())
                    .collection("foo")
                    .insertMany([
                        { name: "foo", longNumber: new Long(1234) },
                        { name: "bar", bigInt: new Long(123412341234) },
                    ]);
            });
            it("should export entire namespace when filter are empty", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toHaveLength(2);
                expect(exportedContent[0]?.name).toEqual("foo");
                expect(exportedContent[1]?.name).toEqual("bar");
            });
            it("should export filter results namespace when there are filters", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: { name: "foo" },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toHaveLength(1);
                expect(exportedContent[0]?.name).toEqual("foo");
            });
            it("should export results limited to the provided limit", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                    limit: 1,
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toHaveLength(1);
                expect(exportedContent[0]?.name).toEqual("foo");
            });
            it("should export results with sorted by the provided sort", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                    limit: 1,
                                    sort: { longNumber: 1 },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toHaveLength(1);
                expect(exportedContent[0]?.name).toEqual("bar");
            });
            it("should export results containing only projected fields", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                    limit: 1,
                                    projection: { _id: 0, name: 1 },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toEqual([
                    {
                        name: "foo",
                    },
                ]);
            });
            it("should export relaxed json when provided jsonExportFormat is relaxed", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        jsonExportFormat: "relaxed",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                    limit: 1,
                                    projection: { _id: 0 },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toEqual([
                    {
                        name: "foo",
                        longNumber: 1234,
                    },
                ]);
            });
            it("should keep an int64 beyond 2^53 exact in the default format", async function () {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("foo")
                    .insertOne({ name: "large", longNumber: Long.fromString("9007199254740993") });

                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: { name: "large" },
                                    limit: 1,
                                    projection: { _id: 0 },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toEqual([
                    {
                        name: "large",
                        longNumber: { $numberLong: "9007199254740993" },
                    },
                ]);
            });
            it("should export canonical json when provided jsonExportFormat is canonical", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        jsonExportFormat: "canonical",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "find",
                                arguments: {
                                    filter: {},
                                    limit: 1,
                                    projection: { _id: 0 },
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toEqual([
                    {
                        name: "foo",
                        longNumber: {
                            $numberLong: "1234",
                        },
                    },
                ]);
            });
            it("should allow exporting an aggregation", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [
                            {
                                name: "aggregate",
                                arguments: {
                                    pipeline: [
                                        {
                                            $match: {},
                                        },
                                        {
                                            $limit: 1,
                                        },
                                    ],
                                },
                            },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent).toHaveLength(1);
                expect(exportedContent[0]?.name).toEqual("foo");
            });
            it("should export the entire namespace for an empty aggregation pipeline", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export for ${integration.randomDbName()}.foo`,
                        exportTarget: [{ name: "aggregate", arguments: { pipeline: [] } }],
                    },
                });
                const content = response.content as CallToolResult["content"];
                const exportURI = contentWithResourceURILink(content)?.uri as string;
                await resourceChangedNotification(integration.mcpClient(), exportURI);
                const localPathPart = contentWithExportPath(content);
                expect(localPathPart).toBeDefined();
                const [, localPath] = /"(.*)"/.exec(String(localPathPart?.text)) ?? [];
                expect(localPath).toBeDefined();
                const exportedContent = JSON.parse(await fs.readFile(localPath as string, "utf8")) as Record<
                    string,
                    unknown
                >[];
                expect(exportedContent.map((doc) => doc.name)).toEqual(["foo", "bar"]);
            });
        });
        describe("server-side JavaScript operators", function () {
            beforeEach(async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("foo")
                    .insertMany([{ age: 5 }, { age: 10 }]);
                integration.mcpServer().userConfig.disableServerSideJs = true;
            });
            afterEach(() => {
                integration.mcpServer().userConfig.disableServerSideJs = true;
            });
            const jsTargets: {
                name: string;
                operator: string;
                exportTarget: Record<string, unknown>[];
            }[] = [
                {
                    name: "find target using $where",
                    operator: "$where",
                    exportTarget: [
                        {
                            name: "find",
                            arguments: {
                                filter: { $where: "function() { return this.age > 8; }" },
                            },
                        },
                    ],
                },
                {
                    name: "aggregate target using $function",
                    operator: "$function",
                    exportTarget: [
                        {
                            name: "aggregate",
                            arguments: {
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
                            },
                        },
                    ],
                },
                {
                    name: "find target using $function in projection",
                    operator: "$function",
                    exportTarget: [
                        {
                            name: "find",
                            arguments: {
                                filter: {},
                                projection: {
                                    doubled: {
                                        $function: {
                                            body: "function(age) { return age * 2; }",
                                            args: ["$age"],
                                            lang: "js",
                                        },
                                    },
                                },
                            },
                        },
                    ],
                },
            ];
            for (const { name, operator, exportTarget } of jsTargets) {
                for (const jsDisabled of [true, false]) {
                    it(`${jsDisabled ? "rejects" : "allows"} ${name} when disableServerSideJs is ${jsDisabled}`, async function () {
                        integration.mcpServer().userConfig.disableServerSideJs = jsDisabled;
                        const response = await integration.mcpClient().callTool({
                            name: "export",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "foo",
                                exportTitle: `Export with ${operator} (disableServerSideJs=${jsDisabled})`,
                                exportTarget,
                            },
                        });
                        if (jsDisabled) {
                            const content = getResponseContent(response.content);
                            expect(content).toContain(`The "${operator}" operator is not allowed.`);
                        } else {
                            const content = response.content as CallToolResult["content"];
                            expect(contentWithResourceURILink(content)).toBeDefined();
                        }
                    });
                }
            }
        });
        describe("write stages", function () {
            beforeEach(async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("foo")
                    .insertMany([{ age: 5 }, { age: 10 }]);
            });
            afterEach(() => {
                integration.mcpServer().userConfig.readOnly = false;
                integration.mcpServer().userConfig.disabledTools = [];
            });
            // No configuration lets export run a write stage, so the rejection
            // reason must not vary with the write-related settings.
            const writeConfigs: {
                name: string;
                apply: () => void;
            }[] = [
                { name: "write operations are allowed", apply: (): void => {} },
                {
                    name: "in readOnly mode",
                    apply: (): void => {
                        integration.mcpServer().userConfig.readOnly = true;
                    },
                },
                {
                    name: "when write operations are disabled",
                    apply: (): void => {
                        integration.mcpServer().userConfig.disabledTools = ["create", "update", "delete"];
                    },
                },
            ];
            for (const stage of [{ $out: "outpeople" }, { $merge: "outpeople" }]) {
                const operator = Object.keys(stage)[0];
                for (const { name, apply } of writeConfigs) {
                    it(`rejects aggregate targets using ${operator} ${name}`, async function () {
                        apply();
                        const response = await integration.mcpClient().callTool({
                            name: "export",
                            arguments: {
                                connectionId,
                                database: integration.randomDbName(),
                                collection: "foo",
                                exportTitle: `Export with ${operator}`,
                                exportTarget: [{ name: "aggregate", arguments: { pipeline: [stage] } }],
                            },
                        });
                        const content = getResponseContent(response.content);
                        expect(content).toContain(
                            "The export tool can not run pipelines with $out or $merge stages. Use the aggregate tool to run a pipeline that writes to a collection."
                        );
                        // The rejection happens before the pipeline runs, so the
                        // targeted collection must not have been created.
                        const collections = await integration
                            .mongoClient()
                            .db(integration.randomDbName())
                            .listCollections({ name: "outpeople" })
                            .toArray();
                        expect(collections).toHaveLength(0);
                    });
                }
                it(`rejects aggregate targets using ${operator} that are not the last stage`, async function () {
                    const response = await integration.mcpClient().callTool({
                        name: "export",
                        arguments: {
                            connectionId,
                            database: integration.randomDbName(),
                            collection: "foo",
                            exportTitle: `Export with ${operator}`,
                            exportTarget: [
                                { name: "aggregate", arguments: { pipeline: [stage, { $match: { age: 5 } }] } },
                            ],
                        },
                    });
                    const content = getResponseContent(response.content);
                    expect(content).toContain("The export tool can not run pipelines with $out or $merge stages.");
                });
            }
            it("allows aggregate targets without write stages", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: "Export without write stages",
                        exportTarget: [
                            { name: "aggregate", arguments: { pipeline: [{ $match: { age: { $gt: 8 } } }] } },
                        ],
                    },
                });
                const content = response.content as CallToolResult["content"];
                expect(contentWithResourceURILink(content)).toBeDefined();
            });
            it("allows find targets while write stages are forbidden", async function () {
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: "Export find target",
                        exportTarget: [{ name: "find", arguments: { filter: {} } }],
                    },
                });
                const content = response.content as CallToolResult["content"];
                expect(contentWithResourceURILink(content)).toBeDefined();
            });
        });
    },
    config: {
        getUserConfig: () => userConfig,
        serverOptions: { resources: [ExportedData] },
    },
});
describeWithMongoDB({
    name: "export tool operation timeout",
    fn: (integration) => {
        beforeEach(async () => {
            await integration
                .mongoClient()
                .db(integration.randomDbName())
                .collection("foo")
                .insertMany([{ name: "foo" }, { name: "bar" }]);
        });
        const targets = [
            {
                name: "find",
                method: "find" as const,
                exportTarget: [{ name: "find", arguments: { filter: {} } }],
            },
            {
                name: "aggregate",
                method: "aggregate" as const,
                exportTarget: [{ name: "aggregate", arguments: { pipeline: [{ $match: {} }] } }],
            },
        ];
        for (const { name, method, exportTarget } of targets) {
            it(`applies exportTimeoutMs as the ${name} cursor maxTimeMS`, async () => {
                const connectionId = await integration.connectMcpClient();
                const entry = await integration.mcpServer().connectionRegistry.peek(connectionId);
                expectDefined(entry);
                const spy = vi.spyOn(entry.getServiceProvider(), method);
                const response = await integration.mcpClient().callTool({
                    name: "export",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "foo",
                        exportTitle: `Export timeout for ${name}`,
                        exportTarget,
                    },
                });
                const content = response.content as CallToolResult["content"];
                await resourceChangedNotification(
                    integration.mcpClient(),
                    contentWithResourceURILink(content)?.uri as string
                );
                expect(spy).toHaveBeenCalledOnce();
                const options = spy.mock.calls[0]?.[3];
                expect(options?.maxTimeMS).toEqual(60_000);
                expect(options).not.toHaveProperty("timeoutMS");
                // The export outlives the tool call, so it must not be tied to the request's abort signal.
                expect(options).not.toHaveProperty("signal");
            });
        }
    },
    config: {
        getUserConfig: () => ({ ...userConfig, exportTimeoutMs: 60_000, timeoutMs: 5_000 }),
        serverOptions: { resources: [ExportedData] },
    },
});
