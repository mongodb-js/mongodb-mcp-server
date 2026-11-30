import {
    getResponseContent,
    databaseParameters,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    defaultTestConfig,
} from "../../../integrationHelpers.js";
import {
    describeWithMongoDB,
    validateAutoConnectBehavior,
    waitUntilSearchIsReady,
    waitUntilSearchIndexIsQueryable,
    getServerVersion,
} from "../../../mongodbHelpers.js";
import type { CreateViewOutput } from "@mongodb-js/mcp-tools-mongodb";
import type { Client } from "@modelcontextprotocol/client";
import type { CollectionInfo, Db } from "mongodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const description =
    "Creates a read-only view in a database. A view is defined by an aggregation pipeline that runs on a source collection or view in the same database. Use this tool, not create-collection, whenever the user asks for a view.";

const pipelineDescription = `\
The aggregation pipeline that defines the view. An empty array creates a view that mirrors the source.
- $out and $merge are not allowed anywhere in a view pipeline.
- $search and $vectorSearch cannot be part of a view definition. Run them against the view afterwards on MongoDB 8.1+; on 8.0, run them against the source collection and reference the view's index by name.
- If the view will back a MongoDB Search or Vector Search index, use only $addFields, $set and $match (with $expr), and do not use $rand or $$USER_ROLES. Search indexes on views require MongoDB 8.0+, and 8.1+ to create them with the create-index tool.
- The view definition is visible to anyone who can list collections, so do not embed sensitive values.`;

const collationDescription =
    "Default collation for the view. Views do not inherit the source collection's collation; without one, string comparisons are binary. All queries on the view use this collation and cannot override it. A view on another view must use the same collation.";

const createViewInvalidArgs = [
    {},
    { database: "test", viewOn: "src", pipeline: [] },
    { database: "test", view: "v", pipeline: [] },
    { database: "test", view: "v", viewOn: "src" },
    { database: "test", view: "v", viewOn: "src", pipeline: "not-an-array" },
    { database: "test", view: 123, viewOn: "src", pipeline: [] },
    { database: "test", view: "v", viewOn: [], pipeline: [] },
    { database: "test", view: "v", viewOn: "src", pipeline: [], collation: { strength: 2 } },
    { database: "test", view: "v", viewOn: "src", pipeline: [], collation: { locale: "en", strength: 9 } },
];

const namespaceExistsMessage = (view: string, database: string): string =>
    `Cannot create view "${view}": a collection or view with that name already exists in database "${database}". Choose a different name, or drop the existing one with the drop-collection tool first.`;

describeWithMongoDB({
    name: "createView tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "create-view",
            description,
            operationType: "create",
            parameters: [
                ...databaseParameters,
                { name: "view", type: "string", description: "Name of the view to create", required: true },
                {
                    name: "viewOn",
                    type: "string",
                    description:
                        "Name of the source collection or view the pipeline runs on. Must be in the same database; pass only the name, without a 'db.' prefix (a dotted value is read as a collection literally named that way).",
                    required: true,
                },
                { name: "pipeline", type: "array", description: pipelineDescription, required: true },
                { name: "collation", type: "object", description: collationDescription, required: false },
            ],
        });
        validateThrowsForInvalidArguments({ integration, name: "create-view", args: createViewInvalidArgs });

        const callCreateView = async (args: Record<string, unknown>): ReturnType<Client["callTool"]> => {
            const connectionId = await integration.connectMcpClient();
            return await integration.mcpClient().callTool({
                name: "create-view",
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
                    view: "active",
                    viewOn: "src",
                    pipeline: [{ $match: { status: "active" } }],
                });
                expect(getResponseContent(response.content)).toEqual(
                    `View "active" created in database "${integration.randomDbName()}" on "src".`
                );
                expect(response.structuredContent as CreateViewOutput).toEqual({
                    database: integration.randomDbName(),
                    view: "active",
                    viewOn: "src",
                    created: true,
                    sourceExists: true,
                });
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
                const response = await callCreateView({ view: "mirror", viewOn: "src", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("mirror").countDocuments()).toBe(2);
            });

            it("applies the collation", async () => {
                await db()
                    .collection("src")
                    .insertMany([{ name: "apple" }, { name: "Apple" }, { name: "banana" }]);
                const response = await callCreateView({
                    view: "ci",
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
                const response = await callCreateView({ view: "orphan", viewOn: "does-not-exist", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(getResponseContent(response.content)).toContain(
                    ` Warning: "does-not-exist" does not exist in database "${integration.randomDbName()}" yet, so the view will return no documents until it is created.`
                );
                expect((response.structuredContent as CreateViewOutput).sourceExists).toBe(false);
                expect((await listNamespaces()).map((c) => c.name)).toContain("orphan");
            });

            it("creates a view on a view", async () => {
                await db().collection("src").insertOne({ a: 1 });
                await callCreateView({ view: "v1", viewOn: "src", pipeline: [] });
                const response = await callCreateView({ view: "v2", viewOn: "v1", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect((response.structuredContent as CreateViewOutput).sourceExists).toBe(true);
                expect(await db().collection("v2").countDocuments()).toBe(1);
            });
        });

        describe("when the name is already taken", () => {
            it("reports an existing collection", async () => {
                await db().collection("taken").insertOne({});
                const response = await callCreateView({ view: "taken", viewOn: "src", pipeline: [] });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toEqual(
                    namespaceExistsMessage("taken", integration.randomDbName())
                );
            });

            it("reports an existing view with a different pipeline", async () => {
                await callCreateView({ view: "dup", viewOn: "src", pipeline: [] });
                const response = await callCreateView({
                    view: "dup",
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }],
                });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toEqual(
                    namespaceExistsMessage("dup", integration.randomDbName())
                );
            });

            it("is idempotent when the view already exists with identical options", async () => {
                await callCreateView({ view: "same", viewOn: "src", pipeline: [{ $match: { a: 1 } }] });
                const response = await callCreateView({
                    view: "same",
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }],
                });
                expect(response.isError).toBeFalsy();
            });
        });

        describe("collation mismatch", () => {
            const mismatchMessage = (view: string, viewOn: string, phrase: string): string =>
                `Cannot create view "${view}" on "${viewOn}": a view defined on another view must use the same collation as that view.${phrase} Pass the same collation, or omit collation only if "${viewOn}" has none.`;

            const createCaseInsensitiveView = async (): Promise<string> => {
                await db()
                    .collection("src")
                    .insertMany([{ name: "apple" }, { name: "Apple" }]);
                const response = await callCreateView({
                    view: "v1",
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
                return ` "v1" uses ${JSON.stringify(filtered)}.`;
            };

            it("rejects a view on a view with a different collation", async () => {
                const phrase = await createCaseInsensitiveView();
                const response = await callCreateView({
                    view: "v2",
                    viewOn: "v1",
                    pipeline: [],
                    collation: { locale: "fr" },
                });
                expect(response.isError).toBe(true);
                const message = getResponseContent(response.content);
                expect(message).toEqual(mismatchMessage("v2", "v1", phrase));
                expect(message).not.toContain("version");
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("v2");

                // An agent that copies the hint into its retry must succeed.
                const hinted = JSON.parse(/ uses (\{.*\})\./.exec(message)?.[1] ?? "null") as Record<string, unknown>;
                const retry = await callCreateView({ view: "v2", viewOn: "v1", pipeline: [], collation: hinted });
                expect(retry.isError).toBeFalsy();
                expect((await listNamespaces()).map((c) => c.name)).toContain("v2");
            });

            it("rejects a view on a view with no collation", async () => {
                const phrase = await createCaseInsensitiveView();
                const response = await callCreateView({ view: "v2", viewOn: "v1", pipeline: [] });
                expect(response.isError).toBe(true);
                expect(getResponseContent(response.content)).toEqual(mismatchMessage("v2", "v1", phrase));
                expect((await listNamespaces()).map((c) => c.name)).not.toContain("v2");
            });

            it("accepts a view on a view with the matching collation", async () => {
                await createCaseInsensitiveView();
                const response = await callCreateView({
                    view: "v2",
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
                const response = await callCreateView({ view: "v", viewOn: "src", pipeline: [] });
                expect(response.isError).toBeFalsy();
                expect(await db().collection("v").find({ name: "apple" }).toArray()).toHaveLength(1);
                const view = (await listNamespaces()).find((c) => c.name === "v");
                expect((view?.options as { collation?: unknown }).collation).toBeUndefined();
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
            for (const pipeline of [[{ $match: {} }, { $out: "x" }], [{ $merge: { into: "x" } }]]) {
                it(`rejects ${JSON.stringify(pipeline)}`, async () => {
                    const response = await callCreateView({ view: "bad", viewOn: "src", pipeline });
                    expect(response.isError).toBe(true);
                    expect(getResponseContent(response.content)).toContain(
                        "Views cannot contain $out or $merge stages"
                    );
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

                for (const pipeline of [functionPipeline, wherePipeline]) {
                    it(`rejects ${JSON.stringify(pipeline).slice(0, 40)}... when disableServerSideJs is true`, async () => {
                        integration.mcpServer().userConfig.disableServerSideJs = true;
                        const response = await callCreateView({ view: "js", viewOn: "src", pipeline });
                        expect(response.isError).toBe(true);
                        expect(getResponseContent(response.content)).toContain("is not allowed");
                        expect((await listNamespaces()).map((c) => c.name)).not.toContain("js");
                    });
                }

                it("creates a $function view when disableServerSideJs is false", async () => {
                    integration.mcpServer().userConfig.disableServerSideJs = false;
                    const response = await callCreateView({ view: "js", viewOn: "src", pipeline: functionPipeline });
                    expect(response.isError).toBeFalsy();
                    expect((await listNamespaces()).map((c) => c.name)).toContain("js");
                });
            });
        });

        validateAutoConnectBehavior({
            integration,
            name: "create-view",
            validation: () => ({
                args: { database: integration.randomDbName(), view: "auto-view", viewOn: "src", pipeline: [] },
                expectedResponse: `View "auto-view" created in database "${integration.randomDbName()}" on "src".`,
            }),
        });
    },
});

describeWithMongoDB({
    name: "createView tool in read-only mode",
    fn: (integration) => {
        it("is not available", async () => {
            const { tools } = await integration.mcpClient().listTools();
            expect(tools.some((tool) => tool.name === "create-view")).toBe(false);
        });
    },
    config: {
        getUserConfig: () => ({ ...structuredClone(defaultTestConfig), readOnly: true }),
    },
});

// Search and Vector Search indexes on views need MongoDB 8.1+ to be created through the server.
// Unverified assumption: the `8.3` tag of mongodb-atlas-local is a MongoDB 8.3 server with mongot.
const ATLAS_LOCAL_IMAGE_WITH_VIEW_SEARCH = "mongodb/mongodb-atlas-local:8.3";

describeWithMongoDB({
    name: "createView tool with search indexes on views",
    fn: (integration) => {
        let connectionId: string;
        const db = (): Db => integration.mongoClient().db(integration.randomDbName());

        beforeEach(async () => {
            connectionId = await integration.connectMcpClient();
            await waitUntilSearchIsReady({ mongoClient: integration.mongoClient() });
        });

        const callTool = async (name: string, args: Record<string, unknown>): ReturnType<Client["callTool"]> =>
            await integration.mcpClient().callTool({
                name,
                arguments: { connectionId, database: integration.randomDbName(), ...args },
            });

        it("runs MongoDB 8.1 or later", async () => {
            const [major = 0, minor = 0] = (await getServerVersion(integration)).split(".").map(Number);
            expect(major > 8 || (major === 8 && minor >= 1)).toBe(true);
        });

        it("creates a lexical search index on a view and searches through it", async () => {
            await db()
                .collection("src")
                .insertMany([
                    { name: "Trail", description: "lightweight hiking boots" },
                    { name: "City", description: "leather office shoes" },
                ]);
            const created = await callTool("create-view", {
                view: "searchable",
                viewOn: "src",
                pipeline: [{ $set: { fullText: { $concat: ["$name", " ", "$description"] } } }],
            });
            expect(created.isError).toBeFalsy();

            const indexed = await callTool("create-index", {
                collection: "searchable",
                name: "view_text",
                definition: [{ type: "search", mappings: { dynamic: true } }],
            });
            expect(indexed.isError).toBeFalsy();
            await waitUntilSearchIndexIsQueryable({
                collection: db().collection("searchable"),
                searchIndex: "view_text",
            });

            // The collection-indexes tool currently fails on views ("... is a view, not a collection"),
            // so the index is verified through the driver instead.
            const searchIndexes = await db().collection("searchable").listSearchIndexes().toArray();
            expect(searchIndexes.map((index) => index.name)).toEqual(["view_text"]);

            const response = await callTool("aggregate", {
                collection: "searchable",
                pipeline: [{ $search: { index: "view_text", text: { query: "hiking", path: "fullText" } } }],
            });
            expect(response.isError).toBeFalsy();
            const content = getResponseContent(response.content);
            expect(content).toContain("Trail");
            expect(content).not.toContain("City");
        });

        it("refuses to index a view whose pipeline uses a stage search does not support", async () => {
            await db().collection("src").insertOne({ name: "a", x: 1 });
            const created = await callTool("create-view", {
                view: "projected",
                viewOn: "src",
                pipeline: [{ $project: { name: 1 } }],
            });
            expect(created.isError).toBeFalsy();

            const indexed = await callTool("create-index", {
                collection: "projected",
                name: "view_bad",
                definition: [{ type: "search", mappings: { dynamic: true } }],
            });
            expect(indexed.isError).toBe(true);
            const content = getResponseContent(indexed.content);
            expect(content).toContain("view definition is incompatible with Atlas Search");
            expect(content).toContain("$project is not allowed");
        });

        it("creates a vector search index on a view and queries it", async () => {
            await db()
                .collection("src")
                .insertMany([
                    { name: "north", a: 1, b: 0, c: 0 },
                    { name: "east", a: 0, b: 1, c: 0 },
                    { name: "up", a: 0, b: 0, c: 1 },
                ]);
            const created = await callTool("create-view", {
                view: "vectors",
                viewOn: "src",
                pipeline: [{ $set: { embedding: ["$a", "$b", "$c"] } }],
            });
            expect(created.isError).toBeFalsy();

            const indexed = await callTool("create-index", {
                collection: "vectors",
                name: "view_vector",
                definition: [
                    {
                        type: "vectorSearch",
                        fields: [{ type: "vector", path: "embedding", numDimensions: 3, similarity: "euclidean" }],
                    },
                ],
            });
            expect(indexed.isError).toBeFalsy();
            await waitUntilSearchIndexIsQueryable({
                collection: db().collection("vectors"),
                searchIndex: "view_vector",
            });

            const response = await callTool("aggregate", {
                collection: "vectors",
                pipeline: [
                    {
                        $vectorSearch: {
                            index: "view_vector",
                            path: "embedding",
                            queryVector: [0, 1, 0],
                            numCandidates: 3,
                            limit: 1,
                        },
                    },
                    { $project: { _id: 0, name: 1 } },
                ],
            });
            expect(response.isError).toBeFalsy();
            const content = getResponseContent(response.content);
            expect(content).toContain("east");
            expect(content).not.toContain("north");
        });
    },
    config: {
        downloadOptions: {
            search: true,
            image: ATLAS_LOCAL_IMAGE_WITH_VIEW_SEARCH,
        },
    },
});
