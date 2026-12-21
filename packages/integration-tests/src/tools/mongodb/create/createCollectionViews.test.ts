import { getResponseContent } from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import type { CreateCollectionOutput } from "@mongodb-js/mcp-tools-mongodb";
import type { Client } from "@modelcontextprotocol/client";
import type { CollectionInfo, Db } from "mongodb";
import { afterEach, describe, expect, it } from "vitest";

const nsExists = (name: string, database: string): string => `namespace ${database}.${name} already exists`;

describeWithMongoDB({
    name: "createCollection tool: views",
    fn: (integration) => {
        const callCreateView = async (args: Record<string, unknown>): ReturnType<Client["callTool"]> => {
            const connectionId = await integration.connectMcpClient();
            return await integration.mcpClient().callTool({
                name: "create-collection",
                arguments: { connectionId, database: integration.randomDbName(), ...args },
            });
        };
        const db = (): Db => integration.mongoClient().db(integration.randomDbName());
        const listNamespaces = async (): Promise<CollectionInfo[]> => await db().listCollections().toArray();

        describe("creating views", () => {
            it("creates a view and reads through it", async () => {
                await db()
                    .collection("src")
                    .insertMany([
                        { a: 1, status: "active" },
                        { a: 2, status: "inactive" },
                    ]);
                const response = await callCreateView({
                    collection: "active",
                    viewOn: "src",
                    pipeline: [{ $match: { status: "active" } }],
                });
                expect(getResponseContent(response.content)).toEqual(
                    `View "active" created in database "${integration.randomDbName()}" on "src".`
                );
                expect(response.structuredContent as CreateCollectionOutput).toEqual({
                    database: integration.randomDbName(),
                    collection: "active",
                    created: true,
                    type: "view",
                    viewOn: "src",
                    pipeline: [{ $match: { status: "active" } }],
                });
                expect(response.structuredContent).not.toHaveProperty("sourceExists");
                const view = (await listNamespaces()).find((c) => c.name === "active");
                expect(view?.type).toBe("view");
                expect((view?.options as { viewOn?: string } | undefined)?.viewOn).toBe("src");
                const docs = await db().collection("active").find().toArray();
                expect(docs).toHaveLength(1);
                expect(docs[0]?.status).toBe("active");
            });

            it("mirrors the source with an empty pipeline", async () => {
                await db()
                    .collection("src")
                    .insertMany([{ a: 1 }, { a: 2 }]);
                const response = await callCreateView({ collection: "mirror", viewOn: "src", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("mirror").countDocuments()).toBe(2);
            });

            it("applies the collation", async () => {
                await db()
                    .collection("src")
                    .insertMany([{ name: "apple" }, { name: "Apple" }, { name: "banana" }]);
                const response = await callCreateView({
                    collection: "ci",
                    viewOn: "src",
                    pipeline: [],
                    collation: { locale: "en", strength: 2 },
                });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("ci").find({ name: "apple" }).toArray()).toHaveLength(2);
                const view = (await listNamespaces()).find((c) => c.name === "ci");
                const collation = (view?.options as { collation?: { locale?: string; strength?: number } }).collation;
                expect(collation?.locale).toBe("en");
                expect(collation?.strength).toBe(2);
            });

            it("warns when the source does not exist but still creates the view", async () => {
                const response = await callCreateView({ collection: "orphan", viewOn: "does-not-exist", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(getResponseContent(response.content)).toContain(
                    ` Note: source "does-not-exist" does not exist in database "${integration.randomDbName()}".`
                );
                expect((response.structuredContent as CreateCollectionOutput).sourceExists).toBe(false);
                expect((await listNamespaces()).map((c) => c.name)).toContain("orphan");
            });

            it("creates a view on a view", async () => {
                await db().collection("src").insertOne({ a: 1 });
                await callCreateView({ collection: "v1", viewOn: "src", pipeline: [] });
                const response = await callCreateView({ collection: "v2", viewOn: "v1", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).not.toHaveProperty("sourceExists");
                expect(await db().collection("v2").countDocuments()).toBe(1);
            });
        });

        describe("when the name is already taken", () => {
            it("NamespaceExists: passes the server error through when a collection has the name (view requested)", async () => {
                await db().collection("taken").insertOne({});
                const response = await callCreateView({ collection: "taken", viewOn: "src", pipeline: [] });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(nsExists("taken", integration.randomDbName()));
            });

            it("NamespaceExists: passes the server error through when a view has the name", async () => {
                await callCreateView({ collection: "dup", viewOn: "src", pipeline: [] });
                const response = await callCreateView({
                    collection: "dup",
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }],
                });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(nsExists("dup", integration.randomDbName()));
            });

            it("NamespaceExists: passes the server error through when creating a collection over an existing view", async () => {
                await db().createCollection("taken2", { viewOn: "src", pipeline: [] });
                const response = await callCreateView({ collection: "taken2" });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(nsExists("taken2", integration.randomDbName()));
            });

            it("is idempotent when the view already exists with identical options", async () => {
                await callCreateView({ collection: "same", viewOn: "src", pipeline: [{ $match: { a: 1 } }] });
                const response = await callCreateView({
                    collection: "same",
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }],
                });
                expect(response.isError).toBeFalsy();
            });
        });

        describe("collation input is validated by MongoDB, not by the tool", () => {
            it.each([
                ["a misspelled key", { locale: "en", strenght: 2 }, "'create.collation.strenght' is an unknown field"],
                ["strength above the maximum", { locale: "en", strength: 9 }, "value must be <= 5"],
                ["an unknown caseFirst value", { locale: "en", caseFirst: "middle" }, "Enumeration value 'middle'"],
                ["an unknown locale", { locale: "xx_bogus" }, "Field 'locale' is invalid"],
            ])("passes MongoDB's error through for %s", async (_name, collation, phrase) => {
                const response = await callCreateView({ collection: "c", viewOn: "src", pipeline: [], collation });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(phrase);
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("c");
            });

            it("does not silently drop a misspelled key on a plain collection either", async () => {
                const response = await callCreateView({ collection: "c2", collation: { locale: "en", strenght: 2 } });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(
                    "'create.collation.strenght' is an unknown field"
                );
            });
        });

        describe("collation mismatch", () => {
            const serverError = (view: string, viewOn: string): string =>
                `Error running create-collection: View ${integration.randomDbName()}.${view} has conflicting collation with view ${integration.randomDbName()}.${viewOn}`;
            const mismatchContext = "A view defined on another view must use the same collation as that view.";

            const createCaseInsensitiveView = async (): Promise<string> => {
                await db()
                    .collection("src")
                    .insertMany([{ name: "apple" }, { name: "Apple" }]);
                const response = await callCreateView({
                    collection: "v1",
                    viewOn: "src",
                    pipeline: [],
                    collation: { locale: "en", strength: 2 },
                });
                expect(response.isError).toBeFalsy();
                const v1 = (await listNamespaces()).find((c) => c.name === "v1");
                const collation = (v1?.options as { collation?: Record<string, unknown> }).collation ?? {};
                // The server adds fields such as `version` that are not valid tool input.
                const inputKeys = [
                    "locale",
                    "caseLevel",
                    "caseFirst",
                    "strength",
                    "numericOrdering",
                    "alternate",
                    "maxVariable",
                    "backwards",
                    "normalization",
                ];
                const filtered = Object.fromEntries(Object.entries(collation).filter(([k]) => inputKeys.includes(k)));
                return JSON.stringify({ view: "v1", collation: filtered });
            };

            it("rejects a view on a view with a different collation", async () => {
                const phrase = await createCaseInsensitiveView();
                const response = await callCreateView({
                    collection: "v2",
                    viewOn: "v1",
                    pipeline: [],
                    collation: { locale: "fr" },
                });
                expect(response.isError).toBe(true);
                const content = response.content as { text: string }[];
                // The server error, then our description, then the untrusted block with the source collation.
                expect(content).toHaveLength(3);
                expect(content[0]?.text).toContain("conflicting collation");
                expect(content[0]?.text).toContain(serverError("v2", "v1"));
                expect(content[1]?.text).toContain(mismatchContext);
                const message = content[2]?.text ?? "";
                expect(message).toContain(phrase);
                expect(message).not.toContain("version");
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("v2");

                // An agent that copies the hint into its retry must succeed.
                const hinted = (
                    JSON.parse(/\{"view".*\}/.exec(message)?.[0] ?? "null") as { collation: Record<string, unknown> }
                ).collation;
                const retry = await callCreateView({ collection: "v2", viewOn: "v1", pipeline: [], collation: hinted });
                expect(retry.isError).toBeFalsy();
                expect((await listNamespaces()).map((c) => c.name)).toContain("v2");
            });

            it("rejects a view on a view with no collation", async () => {
                const phrase = await createCaseInsensitiveView();
                const response = await callCreateView({ collection: "v2", viewOn: "v1", pipeline: [] });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain(serverError("v2", "v1"));
                expect((response.content as { text: string }[])[1]?.text).toContain(mismatchContext);
                expect((response.content as { text: string }[])[2]?.text).toContain(phrase);
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("v2");
            });

            it("shows the source's collation when the request has the same locale but not its other keys", async () => {
                const phrase = await createCaseInsensitiveView();
                const response = await callCreateView({
                    collection: "v2",
                    viewOn: "v1",
                    pipeline: [],
                    collation: { locale: "en" },
                });
                expect(response.isError).toBe(true);
                const content = response.content as { text: string }[];
                expect(content).toHaveLength(3);
                expect(content[0]?.text).toContain(serverError("v2", "v1"));
                expect(content[1]?.text).toContain(mismatchContext);
                expect(content[2]?.text).toContain(phrase);
            });

            it("accepts a view on a view with the matching collation", async () => {
                await createCaseInsensitiveView();
                const response = await callCreateView({
                    collection: "v2",
                    viewOn: "v1",
                    pipeline: [],
                    collation: { locale: "en", strength: 2 },
                });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("v2").find({ name: "apple" }).toArray()).toHaveLength(2);
            });

            it("does not inherit the collation of the source collection", async () => {
                await db().createCollection("src", { collation: { locale: "en", strength: 2 } });
                await db()
                    .collection("src")
                    .insertMany([{ name: "apple" }, { name: "Apple" }]);
                const response = await callCreateView({ collection: "v", viewOn: "src", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("v").find({ name: "apple" }).toArray()).toHaveLength(1);
                const view = (await listNamespaces()).find((c) => c.name === "v");
                expect((view?.options as { collation?: unknown }).collation).toBeUndefined();
            });

            it("does not blame the source when the conflicting view is read by the pipeline", async () => {
                await createCaseInsensitiveView();
                const response = await callCreateView({
                    collection: "v2",
                    viewOn: "src",
                    pipeline: [{ $lookup: { from: "v1", localField: "name", foreignField: "name", as: "m" } }],
                });
                expect(response.isError).toBe(true);
                // The server error alone, which names the view that conflicts.
                expect(response.content).toHaveLength(1);
                expect(getResponseContent(response.content)).toContain("conflicting collation");
                expect(getResponseContent(response.content)).not.toContain("source view and its collation");
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("v2");
            });

            it("does not blame a source collection that has a collation, when the conflict is with a view in the pipeline", async () => {
                // A view does not inherit its source collection's collation, so the collection is never the culprit.
                await db().createCollection("c_fr", { collation: { locale: "fr" } });
                await db().collection("other").insertOne({ name: "a" });
                await db().createCollection("v_en", { viewOn: "other", pipeline: [], collation: { locale: "en" } });
                const response = await callCreateView({
                    collection: "x",
                    viewOn: "c_fr",
                    pipeline: [{ $lookup: { from: "v_en", localField: "name", foreignField: "name", as: "m" } }],
                });
                expect(response.isError).toBe(true);
                expect(response.content).toHaveLength(1);
                expect(getResponseContent(response.content)).toContain("conflicting collation");
                expect(getResponseContent(response.content)).not.toContain("source view and its collation");
            });

            it("treats a simple collation as none when the conflicting view is read by the pipeline", async () => {
                await createCaseInsensitiveView();
                const response = await callCreateView({
                    collection: "v2",
                    viewOn: "src",
                    pipeline: [{ $lookup: { from: "v1", localField: "name", foreignField: "name", as: "m" } }],
                    collation: { locale: "simple" },
                });
                expect(response.isError).toBe(true);
                expect(response.content).toHaveLength(1);
                expect(getResponseContent(response.content)).toContain("conflicting collation");
                expect(getResponseContent(response.content)).not.toContain("source view and its collation");
            });

            it("surfaces the server error when $lookup targets a view with a different collation", async () => {
                await createCaseInsensitiveView();
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "aggregate",
                    arguments: {
                        connectionId,
                        database: integration.randomDbName(),
                        collection: "src",
                        pipeline: [{ $lookup: { from: "v1", localField: "name", foreignField: "name", as: "m" } }],
                    },
                });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain("Cannot override a view's default collation");
            });
        });

        describe("pipeline guards", () => {
            for (const [stage, pipeline] of [
                ["$out", [{ $match: {} }, { $out: "x" }]],
                ["$merge", [{ $merge: { into: "x" } }]],
            ] as const) {
                it(`OptionNotSupportedOnView: passes the server error through for ${stage} in a view pipeline`, async () => {
                    const response = await callCreateView({ collection: "bad", viewOn: "src", pipeline });
                    expect(response.isError).toBe(true);
                    const text = getResponseContent(response.content);
                    expect(text).toContain(stage);
                    expect(text).toContain("cannot be used in the view definition");
                    expect(text).toContain("because it writes to disk");
                    const names = (await listNamespaces()).map((c) => c.name);
                    expect(names).not.toContain("bad");
                    expect(names).not.toContain("x");
                });
            }

            describe("server-side JavaScript", () => {
                afterEach(() => {
                    integration.mcpServer().userConfig.disableServerSideJs = true;
                });
                const functionPipeline = [
                    {
                        $addFields: {
                            f: { $function: { body: "function(){return 1}", args: [], lang: "js" } },
                        },
                    },
                ];
                const wherePipeline = [{ $match: { $where: "function() { return true; }" } }];
                const accumulatorPipeline = [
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
                ];

                for (const pipeline of [functionPipeline, wherePipeline, accumulatorPipeline]) {
                    it(`rejects ${JSON.stringify(pipeline).slice(0, 40)}... when disableServerSideJs is true`, async () => {
                        integration.mcpServer().userConfig.disableServerSideJs = true;
                        const response = await callCreateView({ collection: "js", viewOn: "src", pipeline });
                        expect(response.isError).toBe(true);
                        expect(getResponseContent(response.content)).toContain("is not allowed");
                        expect((await listNamespaces()).map((c) => c.name)).not.toContain("js");
                    });
                }

                it("creates a $function view when disableServerSideJs is false", async () => {
                    integration.mcpServer().userConfig.disableServerSideJs = false;
                    const response = await callCreateView({
                        collection: "js",
                        viewOn: "src",
                        pipeline: functionPipeline,
                    });
                    expect(response.isError).toBeFalsy();
                    expect((await listNamespaces()).map((c) => c.name)).toContain("js");
                });
            });
        });

        describe("collections and argument errors", () => {
            it("reports type collection for a plain collection", async () => {
                const response = await callCreateView({ collection: "plain" });
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toEqual({
                    database: integration.randomDbName(),
                    collection: "plain",
                    created: true,
                    type: "collection",
                });
                const created = (await listNamespaces()).find((c) => c.name === "plain");
                expect(created?.type).toBe("collection");
            });

            it("creates a collection with a default collation", async () => {
                const response = await callCreateView({
                    collection: "ci_collection",
                    collation: { locale: "en", strength: 2 },
                });
                expect(response.isError).toBeFalsy();
                expect((response.structuredContent as CreateCollectionOutput).collation).toEqual({
                    locale: "en",
                    strength: 2,
                });
                await db()
                    .collection("ci_collection")
                    .insertMany([{ n: "apple" }, { n: "Apple" }]);
                expect(await db().collection("ci_collection").find({ n: "apple" }).toArray()).toHaveLength(2);
            });

            it("defaults the pipeline to an empty array for a view", async () => {
                await db().collection("src").insertOne({ a: 1 });
                const response = await callCreateView({ collection: "mirror2", viewOn: "src" });
                expect(response.isError).toBeFalsy();
                expect((response.structuredContent as CreateCollectionOutput).pipeline).toEqual([]);
                expect(await db().collection("mirror2").countDocuments()).toBe(1);
            });

            it("InvalidOptions: passes the server error through for pipeline without viewOn and creates nothing", async () => {
                const response = await callCreateView({ collection: "nope", pipeline: [] });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toContain("'pipeline' requires 'viewOn'");
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("nope");
            });
        });

        validateAutoConnectBehavior({
            integration,
            name: "create-collection",
            validation: () => ({
                args: { database: integration.randomDbName(), collection: "auto-view", viewOn: "src", pipeline: [] },
                expectedResponse: `View "auto-view" created in database "${integration.randomDbName()}" on "src".`,
            }),
        });
    },
});
