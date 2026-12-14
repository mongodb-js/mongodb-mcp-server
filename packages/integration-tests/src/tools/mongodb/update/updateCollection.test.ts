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
const viewOnDescription =
    "Changing a view: the new source collection or view, in the same database. When changing a view, give both viewOn and pipeline: deployments with authentication enabled, such as Atlas, reject a change with only one of them. To keep one unchanged, pass its current value as shown by list-collections. Pass only the name, without a 'db.' prefix.";

const pipelineDescription = `\
Changing a view: the new pipeline of the view. When changing a view, give both viewOn and pipeline: deployments with authentication enabled, such as Atlas, reject a change with only one of them. To keep one unchanged, pass its current value as shown by list-collections. It fully replaces the existing pipeline, so pass the complete pipeline, not just the changes. An empty array does not mean "unchanged": it replaces the definition with an empty pipeline, so the view mirrors its source. $out and $merge are not allowed. If the view will back a Search or Vector Search index, use only $addFields, $set and $match (with $expr). The definition is visible to anyone who can list collections.`;

describeWithMongoDB({
    name: "updateCollection tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "update-collection",
            description:
                "Renames a collection (newName, optionally dropTarget), or changes the definition of a view (viewOn and pipeline together: give both, passing the current value for the one that stays the same). The action is worked out from the arguments given. Only renames and view changes are supported: other collection settings such as validators or TTL cannot be changed with this tool, and a view's collation is fixed when it is created. Views cannot be renamed.",
            operationType: "update",
            parameters: [
                ...databaseParameters.map((p) =>
                    p.name === "database" ? { ...p, description: "Both cases: database name" } : p
                ),
                {
                    name: "collection",
                    description: "Both cases: name of the collection to rename, or of the view to change",
                    type: "string",
                    required: true,
                },
                {
                    name: "newName",
                    description: "Renaming a collection: the new name for the collection. Views cannot be renamed.",
                    type: "string",
                    required: false,
                },
                {
                    name: "dropTarget",
                    description:
                        "Renaming a collection, only with newName: if true, drops the target collection if it exists",
                    type: "boolean",
                    required: false,
                },
                { name: "viewOn", description: viewOnDescription, type: "string", required: false },
                { name: "pipeline", description: pipelineDescription, type: "array", required: false },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "update-collection",
            args: [
                {},
                { database: 123, collection: "bar" },
                { database: "test", collection: [], newName: "foo" },
                { database: "test", collection: "bar", newName: 10 },
                { database: "test", collection: "bar", newName: "foo", dropTarget: "true" },
                { database: "test", collection: "bar", newName: "foo", dropTarget: 1 },
            ],
        });
        describe("with non-existing database", () => {
            it("returns an error", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "update-collection",
                    arguments: { connectionId, database: "non-existent", collection: "foos", newName: "bar" },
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
                        newName: "foo",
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
                        newName: "after",
                    },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    `Collection "before" renamed to "after" in database "${integration.randomDbName()}".`
                );
                const structuredContent = response.structuredContent as UpdateCollectionOutput;
                expect(structuredContent.database).toBe(integration.randomDbName());
                expect(structuredContent.collection).toBe("before");
                expect(structuredContent.newName).toBe("after");
                expect(structuredContent.renamed).toBe(true);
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
                        newName: "after",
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
                        newName: "after",
                        dropTarget: true,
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
                        newName: "after",
                        dropTarget: true,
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
                        newName: "after",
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

            it("replaces the pipeline and keeps viewOn", async () => {
                const response = await call({ collection: "v", pipeline: [{ $match: { k: "y" } }] });
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toEqual({
                    database: integration.randomDbName(),
                    collection: "v",
                    viewUpdated: true,
                    viewOn: "src",
                    pipeline: [{ $match: { k: "y" } }],
                });
                expect((await viewInfo("v")).viewOn).toBe("src");
                expect(await db().collection("v").find().toArray()).toEqual([expect.objectContaining({ a: 2 })]);
            });

            it("changes viewOn and keeps the pipeline", async () => {
                const response = await call({ collection: "v", viewOn: "other" });
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toMatchObject({
                    viewUpdated: true,
                    viewOn: "other",
                    pipeline: [{ $match: { k: "x" } }],
                });
                expect(response.structuredContent).not.toHaveProperty("sourceExists");
                expect((await viewInfo("v")).viewOn).toBe("other");
            });

            it("changes viewOn and pipeline together; an empty pipeline mirrors the source", async () => {
                const response = await call({ collection: "v", viewOn: "other", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("v").countDocuments()).toBe(1);
            });

            it("notes a missing source but still updates", async () => {
                const response = await call({ collection: "v", viewOn: "missing" });
                expect(response.isError).toBeFalsy();
                expect(getResponseContent(response.content)).toContain(
                    `Note: source "missing" does not exist in database "${integration.randomDbName()}", so the view will return no documents until it is created.`
                );
                expect((response.structuredContent as UpdateCollectionOutput).sourceExists).toBe(false);
                expect((await viewInfo("v")).viewOn).toBe("missing");
            });

            it("NamespaceNotFound: returns MongoDB's error unchanged for a view change on a missing view", async () => {
                const response = await call({ collection: "missing_view", pipeline: [] });
                expect(response.isError).toBe(true);
                const text = getResponseContent(response.content);
                expect(text).toContain("does not exist");
                expect(text).not.toContain("Cannot update");
            });

            it("rename of a missing source keeps the existing message", async () => {
                const response = await call({ collection: "missing_coll", newName: "x" });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toBe(
                    `Cannot update "missing_coll" because it doesn't exist in database "${integration.randomDbName()}".`
                );
            });

            it("rename onto an existing target keeps the existing message", async () => {
                const response = await call({ collection: "src", newName: "other" });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain('set the "dropTarget" argument to true');
            });

            it.each([
                ["with a view change", { viewOn: "other" }],
                ["alone", {}],
            ])("rejects dropTarget true without newName, %s", async (_name, extra) => {
                const response = await call({ collection: "v", dropTarget: true, ...extra });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain("dropTarget only applies to renames");
                expect((await viewInfo("v")).viewOn).toBe("src");
            });

            it("rejects nothing to update", async () => {
                const response = await call({ collection: "v" });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain("Nothing to update");
            });

            it("CommandNotSupportedOnView: passes the server error through when renaming a view", async () => {
                const response = await call({ collection: "v", newName: "w" });
                expect(response.isError).toBe(true);
                const text = getResponseContent(response.content);
                expect(text).toContain(`cannot rename view: ${integration.randomDbName()}.v`);
                expect(text).not.toContain("Create a new view");
                expect((await viewInfo("v")).viewOn).toBe("src");
            });

            it.each([
                ["viewOn", { viewOn: "other" }],
                ["pipeline", { pipeline: [] }],
            ])(
                "InvalidOptions: passes the server error through for %s on a collection",
                async (stageOrField, extra) => {
                    const response = await call({ collection: "src", ...extra });
                    expect(response.isError).toBe(true);
                    const text = getResponseContent(response.content);
                    expect(text).toContain("option only supported on a view");
                    expect(text).toContain(stageOrField);
                    expect(text).not.toContain("is a collection, not a view");
                    expect(await db().collection("src").countDocuments()).toBe(2);
                }
            );

            it("rejects newName combined with viewOn or pipeline", async () => {
                for (const extra of [{ viewOn: "other" }, { pipeline: [] }]) {
                    const response = await call({ collection: "v", newName: "w", ...extra });
                    expect(response.isError).toBe(true);
                    expect(getResponseContent(response.content)).toContain("cannot be combined");
                }
                expect((await viewInfo("v")).viewOn).toBe("src");
            });

            it.each([
                ["$out", [{ $out: "x" }]],
                ["$merge", [{ $merge: { into: "x" } }]],
            ])(
                "OptionNotSupportedOnView: passes the server error through for %s and leaves the view untouched",
                async (stageOrField, pipeline) => {
                    const response = await call({ collection: "v", pipeline });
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
                const response = await call({ collection: "v", viewOn: "v2" });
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
                        const response = await call({ collection: "v", pipeline });
                        expect(response.isError).toBe(true);
                        expect(getResponseContent(response.content)).toContain("is not allowed");
                        expect((await viewInfo("v")).pipeline).toEqual([{ $match: { k: "x" } }]);
                    }
                );
            });

            it("omits sourceExists when the new source exists, and reports false when it is missing", async () => {
                const existing = await call({ collection: "v", viewOn: "other" });
                expect(existing.structuredContent).not.toHaveProperty("sourceExists");
                const missing = await call({ collection: "v", viewOn: "nowhere" });
                expect(missing.structuredContent).toMatchObject({ sourceExists: false });
            });

            it("does not accept a collation", async () => {
                const response = await call({ collection: "v", collation: { locale: "en" } });
                expect(response.isError).toBe(true);
            });
        });

        validateAutoConnectBehavior({
            integration,
            name: "update-collection",
            validation: () => {
                return {
                    args: { database: integration.randomDbName(), collection: "coll1", newName: "coll2" },
                    expectedResponse: `Collection "coll1" renamed to "coll2" in database "${integration.randomDbName()}".`,
                };
            },
            beforeEachImpl: async () => {
                await integration.mongoClient().db(integration.randomDbName()).createCollection("coll1");
            },
        });
    },
});
