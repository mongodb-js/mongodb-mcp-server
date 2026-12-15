import {
    getResponseContent,
    databaseParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import type { UpdateCollectionOutput } from "@mongodb-js/mcp-tools-mongodb";
describeWithMongoDB({
    name: "updateCollection tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "update-collection",
            description:
                "Updates a collection or a view. Set update to one of: a rename of a collection (newName, and dropTarget to replace an existing target), or a change to a view's definition (viewOn and pipeline). Views cannot be renamed, and no other settings can be changed.",
            operationType: "update",
            parameters: [
                ...databaseParameters.map((p) => (p.name === "database" ? { ...p, description: "Database name" } : p)),
                {
                    name: "collection",
                    description: "Name of the collection to rename, or of the view to change",
                    type: "string",
                    required: true,
                },
                {
                    name: "update",
                    description: "What to update: rename a collection, or change the definition of a view",
                    type: "array",
                    required: true,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "update-collection",
            args: [
                {},
                { database: 123, collection: "bar", update: [{ type: "rename", newName: "foo" }] },
                { database: "test", collection: [], update: [{ type: "rename", newName: "foo" }] },
                { database: "test", collection: "bar", update: [{ type: "rename", newName: 10 }] },
                {
                    database: "test",
                    collection: "bar",
                    update: [{ type: "rename", newName: "foo", dropTarget: "true" }],
                },
                { database: "test", collection: "bar", update: [{ type: "rename", newName: "foo", dropTarget: 1 }] },
                { database: "test", collection: "bar", update: { type: "rename", newName: "foo" } },
                { database: "test", collection: "bar", update: [] },
                { database: "test", collection: "bar", update: [{ type: "other" }] },
                { database: "test", collection: "bar", update: [{ type: "view", viewOn: "src" }] },
                { database: "test", collection: "bar", update: [{ type: "view", pipeline: [] }] },
            ],
        });
        describe("with non-existing database", () => {
            it("returns an error", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: "non-existent",
                        collection: "foos",
                        update: [{ type: "rename", newName: "bar" }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(`Cannot update "foos" because it doesn't exist in database "non-existent".`);
            });
        });
        describe("with non-existing collection", () => {
            it("returns an error", async () => {
                await integration.mongoClient().db(integration.randomDbName()).collection("bar").insertOne({});
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "non-existent",
                        update: [{ type: "rename", newName: "foo" }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Cannot update "non-existent" because it doesn't exist in database "${integration.randomDbName()}".`
                );
            });
        });
        describe("with existing collection", () => {
            it("renames to non-existing collection", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .insertOne({ value: 42 });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "before",
                        update: [{ type: "rename", newName: "after" }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "before" renamed to "after" in database "${integration.randomDbName()}".`
                );
                const structuredContent = response.structuredContent as UpdateCollectionOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("before");
                expect(structuredContent.update).toEqual({ type: "rename", newName: "after", renamed: true });
                const docsInBefore = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .find({})
                    .toArray();
                expect(docsInBefore).toHaveLength(0);
                const docsInAfter = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .find({})
                    .toArray();
                expect(docsInAfter).toHaveLength(1);
                expect(docsInAfter[0]?.value).toEqual(42);
            });
            it("returns an error when renaming to an existing collection", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .insertOne({ value: 42 });
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .insertOne({ value: 84 });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "before",
                        update: [{ type: "rename", newName: "after" }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Cannot rename the requested collection because the target collection already exists. If you want to overwrite it, set the "dropTarget" argument to true.`
                );
                // Ensure no data was lost
                const docsInBefore = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .find({})
                    .toArray();
                expect(docsInBefore).toHaveLength(1);
                expect(docsInBefore[0]?.value).toEqual(42);
                const docsInAfter = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .find({})
                    .toArray();
                expect(docsInAfter).toHaveLength(1);
                expect(docsInAfter[0]?.value).toEqual(84);
            });
            it("renames to existing collection with dropTarget", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .insertOne({ value: 42 });
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .insertOne({ value: 84 });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "before",
                        update: [{ type: "rename", newName: "after", dropTarget: true }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "before" renamed to "after" in database "${integration.randomDbName()}".`
                );
                // Ensure the data was moved
                const docsInBefore = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .find({})
                    .toArray();
                expect(docsInBefore).toHaveLength(0);
                const docsInAfter = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .find({})
                    .toArray();
                expect(docsInAfter).toHaveLength(1);
                expect(docsInAfter[0]?.value).toEqual(42);
            });
        });
        describe("when dropping the target collection is not allowed", () => {
            afterEach(() => {
                integration.mcpServer().userConfig.disabledTools = [];
            });
            it("does not drop the target collection when 'delete' operations are disabled", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .insertOne({ value: 42 });
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .insertOne({ value: 84 });
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.disabledTools = ["delete"];
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "before",
                        update: [{ type: "rename", newName: "after", dropTarget: true }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    "Error running update-collection: When 'delete' operations are disabled, you can not rename a collection with 'dropTarget' set to true, as it would drop the target collection."
                );
                // Ensure no data was lost
                const docsInBefore = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .find({})
                    .toArray();
                expect(docsInBefore).toHaveLength(1);
                expect(docsInBefore[0]?.value).toEqual(42);
                const docsInAfter = await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("after")
                    .find({})
                    .toArray();
                expect(docsInAfter).toHaveLength(1);
                expect(docsInAfter[0]?.value).toEqual(84);
            });
            it("still allows renaming without dropTarget when 'delete' operations are disabled", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .collection("before")
                    .insertOne({ value: 42 });
                const connectionId = await integration.connectMcpClient();
                integration.mcpServer().userConfig.disabledTools = ["delete"];
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "before",
                        update: [{ type: "rename", newName: "after" }],
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "before" renamed to "after" in database "${integration.randomDbName()}".`
                );
            });
        });

        describe("views", () => {
            const db = (): ReturnType<ReturnType<typeof integration.mongoClient>["db"]> =>
                integration.mongoClient().db(integration.randomDbName());
            const call = async (args: Record<string, unknown>): ReturnType<Client["callTool"]> => {
                const connectionId = await integration.connectMcpClient();
                return await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: { connectionId, database: integration.randomDbName(), ...args },
                });
            };
            const viewInfo = async (name: string): Promise<{ viewOn?: string; pipeline?: unknown[] }> => {
                const [info] = await db().listCollections({ name }).toArray();
                const entry = info as unknown as { options?: { viewOn?: string; pipeline?: unknown[] } } | undefined;
                return entry?.options ?? {};
            };

            beforeEach(async () => {
                await db()
                    .collection("src")
                    .insertMany([
                        { a: 1, k: "x" },
                        { a: 2, k: "y" },
                    ]);
                await db().collection("other").insertOne({ a: 3 });
                await db().createCollection("v", { viewOn: "src", pipeline: [{ $match: { k: "x" } }] });
            });

            const changeView = (
                collection: string,
                viewOn: string,
                pipeline: unknown[]
            ): ReturnType<Client["callTool"]> => call({ collection, update: [{ type: "view", viewOn, pipeline }] });
            const rename = (collection: string, newName: string): ReturnType<Client["callTool"]> =>
                call({ collection, update: [{ type: "rename", newName }] });

            it("replaces the pipeline and keeps viewOn", async () => {
                const response = await changeView("v", "src", [{ $match: { k: "y" } }]);
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toEqual({
                    database: integration.randomDbName(),
                    collection: "v",
                    update: { type: "view", viewOn: "src", pipeline: [{ $match: { k: "y" } }] },
                });
                expect((await viewInfo("v")).viewOn).toBe("src");
                expect(await db().collection("v").find().toArray()).toEqual([expect.objectContaining({ a: 2 })]);
            });

            it("changes viewOn and keeps the pipeline", async () => {
                const response = await changeView("v", "other", [{ $match: { k: "x" } }]);
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toMatchObject({
                    update: { type: "view", viewOn: "other", pipeline: [{ $match: { k: "x" } }] },
                });
                expect((response.structuredContent as UpdateCollectionOutput).update).not.toHaveProperty(
                    "sourceExists"
                );
                expect((await viewInfo("v")).viewOn).toBe("other");
            });

            it("an empty pipeline mirrors the source", async () => {
                const response = await changeView("v", "other", []);
                expect(response.isError).toBeFalsy();
                expect(await db().collection("v").countDocuments()).toBe(1);
            });

            it("notes a missing source but still updates", async () => {
                const response = await changeView("v", "missing", []);
                expect(response.isError).toBeFalsy();
                expect(getResponseContent(response.content)).toContain(
                    `Note: source "missing" does not exist in database "${integration.randomDbName()}", so the view will return no documents until it is created.`
                );
                expect((response.structuredContent as UpdateCollectionOutput).update).toMatchObject({
                    type: "view",
                    sourceExists: false,
                });
                expect((await viewInfo("v")).viewOn).toBe("missing");
            });

            it("NamespaceNotFound: returns MongoDB's error unchanged for a view change on a missing view", async () => {
                const response = await changeView("missing_view", "src", []);
                expect(response.isError).toBe(true);
                const text = getResponseContent(response.content);
                expect(text).toContain("does not exist");
                expect(text).not.toContain("Cannot update");
            });

            it("rename of a missing source keeps the existing message", async () => {
                const response = await rename("missing_coll", "x");
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toBe(
                    `Cannot update "missing_coll" because it doesn't exist in database "${integration.randomDbName()}".`
                );
            });

            it("rename onto an existing target keeps the existing message", async () => {
                const response = await rename("src", "other");
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain('set the "dropTarget" argument to true');
            });

            it("CommandNotSupportedOnView: passes the server error through when renaming a view", async () => {
                const response = await rename("v", "w");
                expect(response.isError).toBe(true);
                const text = getResponseContent(response.content);
                expect(text).toContain(`cannot rename view: ${integration.randomDbName()}.v`);
                expect(text).not.toContain("Create a new view");
                expect((await viewInfo("v")).viewOn).toBe("src");
            });

            it("InvalidOptions: passes the server error through for a view change on a collection", async () => {
                const response = await changeView("src", "other", []);
                expect(response.isError).toBe(true);
                const text = getResponseContent(response.content);
                expect(text).toContain("option only supported on a view");
                expect(text).not.toContain("is a collection, not a view");
                expect(await db().collection("src").countDocuments()).toBe(2);
            });

            it.each([
                ["$out", [{ $out: "x" }]],
                ["$merge", [{ $merge: { into: "x" } }]],
            ])(
                "OptionNotSupportedOnView: passes the server error through for %s and leaves the view untouched",
                async (stageOrField, pipeline) => {
                    const response = await changeView("v", "src", pipeline);
                    expect(response.isError).toBe(true);
                    const text = getResponseContent(response.content);
                    expect(text).toContain(stageOrField);
                    expect(text).toContain("cannot be used in the view definition");
                    expect(text).toContain("because it writes to disk");
                    expect(text).not.toContain("Views cannot contain $out or $merge stages");
                    expect((await viewInfo("v")).pipeline).toEqual([{ $match: { k: "x" } }]);
                }
            );

            it("passes MongoDB's view cycle error through", async () => {
                await db().createCollection("v2", { viewOn: "v", pipeline: [] });
                const response = await changeView("v", "v2", []);
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain("View cycle detected");
                expect((await viewInfo("v")).viewOn).toBe("src");
            });

            describe("server-side JavaScript", () => {
                afterEach(() => {
                    integration.mcpServer().userConfig.disableServerSideJs = true;
                });
                const pipelines = {
                    $function: [
                        { $addFields: { f: { $function: { body: "function(){return 1}", args: [], lang: "js" } } } },
                    ],
                    $where: [{ $match: { $where: "function() { return true; }" } }],
                    $accumulator: [
                        {
                            $group: {
                                _id: null,
                                n: {
                                    $accumulator: {
                                        init: "function(){return 0}",
                                        accumulate: "function(s){return s}",
                                        accumulateArgs: [],
                                        merge: "function(a,b){return a}",
                                        lang: "js",
                                    },
                                },
                            },
                        },
                    ],
                };
                it.each(Object.entries(pipelines))(
                    "rejects %s when disableServerSideJs is true",
                    async (stageOrField, pipeline) => {
                        integration.mcpServer().userConfig.disableServerSideJs = true;
                        const response = await changeView("v", "src", pipeline);
                        expect(response.isError).toBe(true);
                        expect(getResponseContent(response.content)).toContain("is not allowed");
                        expect((await viewInfo("v")).pipeline).toEqual([{ $match: { k: "x" } }]);
                    }
                );
            });

            it("omits sourceExists when the new source exists, and reports false when it is missing", async () => {
                const existing = await changeView("v", "other", []);
                expect((existing.structuredContent as UpdateCollectionOutput).update).not.toHaveProperty(
                    "sourceExists"
                );
                const missing = await changeView("v", "nowhere", []);
                expect((missing.structuredContent as UpdateCollectionOutput).update).toMatchObject({
                    sourceExists: false,
                });
            });
        });

        validateAutoConnectBehavior({
            integration,
            name: "update-collection",
            validation: () => {
                return {
                    args: {
                        database: integration.randomDbName(),
                        collection: "coll1",
                        update: [{ type: "rename", newName: "coll2" }],
                    },
                    expectedResponse: `Collection "coll1" renamed to "coll2" in database "${integration.randomDbName()}".`,
                };
            },
            beforeEachImpl: async () => {
                await integration.mongoClient().db(integration.randomDbName()).createCollection("coll1");
            },
        });
    },
});
