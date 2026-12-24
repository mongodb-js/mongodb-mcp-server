import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expectDefined, getResponseContent } from "../../integrationHelpers.js";
import { createAtlasLocalDeployment, describeWithAtlasLocal } from "./atlasLocalHelpers.js";
import type { Client } from "@modelcontextprotocol/client";
import type { CollectionIndexesOutput } from "@mongodb-js/mcp-tools-mongodb";

// Search indexes on views need MongoDB 8.1+, which the latest and preview Atlas Local images provide.
// These tests deliberately do not assert on whether the source collection's or sibling views' search
// indexes are listed for a view, because that differs between server versions.
describeWithAtlasLocal({
    name: "search indexes on views with Atlas Local",
    fn: (integration) => {
        const deploymentName = `test-views-${Date.now()}`;
        const database = "views_db";
        let connectionId = "";

        const call = async (name: string, args: Record<string, unknown>): ReturnType<Client["callTool"]> =>
            await integration.mcpClient().callTool({ name, arguments: { connectionId, database, ...args } });

        // The MCP client is recreated for every test, so the connection is made per test while the
        // deployment and the seed data are shared.
        const connect = async (): Promise<void> => {
            const response = await integration.mcpClient().callTool({
                name: "atlas-local-connect-deployment",
                arguments: { deploymentName },
            });
            const id = (response.structuredContent as { connectionId?: string } | undefined)?.connectionId;
            expectDefined(id);
            connectionId = id;
        };

        beforeAll(async () => {
            await createAtlasLocalDeployment(integration, { deploymentName });
            await connect();
            await call("insert-many", {
                collection: "src",
                documents: [
                    { name: "apple", kind: "fruit" },
                    { name: "Apple", kind: "fruit" },
                    { name: "carrot", kind: "veg" },
                ],
            });
        }, 300_000);

        beforeEach(async () => {
            await connect();
        });

        afterAll(async () => {
            try {
                await integration.mcpClient().callTool({
                    name: "atlas-local-delete-deployment",
                    arguments: { deploymentName },
                });
            } catch (error) {
                console.warn(`Failed to delete deployment ${deploymentName}:`, error);
            }
        });

        const collectionIndexes = async (collection: string): Promise<CollectionIndexesOutput> => {
            const response = await call("collection-indexes", { collection });
            expect(response.isError).toBeFalsy();
            return response.structuredContent as CollectionIndexesOutput;
        };

        describe("collection-indexes on a view with a search index", () => {
            it("returns no classic indexes, the view's search index, viewOn and a note", async () => {
                const view = await call("create-collection", {
                    collection: "fruit_view",
                    viewOn: "src",
                    // Search indexes on views only accept $addFields, $set and $match with $expr.
                    pipeline: [{ $match: { $expr: { $eq: ["$kind", "fruit"] } } }],
                });
                expect(view.isError).toBeFalsy();

                const index = await call("create-index", {
                    collection: "fruit_view",
                    name: "fruit_search",
                    definition: [{ type: "search", mappings: { dynamic: true } }],
                });
                expect(index.isError).toBeFalsy();

                await vi.waitFor(
                    async () => {
                        const result = await collectionIndexes("fruit_view");
                        expect(result.searchIndexes.map((i) => i.name)).toContain("fruit_search");
                    },
                    { timeout: 60_000, interval: 1_000 }
                );

                const result = await collectionIndexes("fruit_view");
                expect(result.classicIndexes).toEqual([]);
                expect(result.classicIndexesCount).toBe(0);
                expect(result.searchIndexes.find((i) => i.name === "fruit_search")).toMatchObject({
                    name: "fruit_search",
                    type: "search",
                });
                expect(result.viewOn).toBe("src");
                expect(result.note).toContain('"fruit_view" is a view');
            });

            it("leaves the source collection's result unchanged: _id_ index and no view fields", async () => {
                const result = await collectionIndexes("src");
                expect(result.classicIndexes.map((i) => i.name)).toContain("_id_");
                expect(result).not.toHaveProperty("viewOn");
                expect(result).not.toHaveProperty("note");
            });
        });

        describe("update-collection on a view (both viewOn and pipeline)", () => {
            // Atlas rejects a change with only one of viewOn and pipeline when authentication is enabled,
            // but Atlas Local accepted it in our run. So only the both-fields call is tested here; the
            // pass-through of the server's error message is covered by a unit test.
            it("updates the view when both viewOn and pipeline are given", async () => {
                const view = await call("create-collection", {
                    collection: "upd_view",
                    viewOn: "src",
                    pipeline: [{ $match: { $expr: { $eq: ["$kind", "fruit"] } } }],
                });
                expect(view.isError).toBeFalsy();

                const response = await call("update-collection", {
                    collection: "upd_view",
                    update: [
                        {
                            type: "view",
                            viewOn: "src",
                            pipeline: [{ $match: { $expr: { $eq: ["$kind", "veg"] } } }],
                        },
                    ],
                });
                expect(response.isError).toBeFalsy();
                expect(response.structuredContent).toMatchObject({
                    update: {
                        type: "view",
                        viewOn: "src",
                        pipeline: [{ $match: { $expr: { $eq: ["$kind", "veg"] } } }],
                    },
                });
            });
        });

        describe("create-collection on this server version", () => {
            it("creates a view with a collation and rejects a view on it with a different collation", async () => {
                const first = await call("create-collection", {
                    collection: "ci_view",
                    viewOn: "src",
                    pipeline: [],
                    collation: { locale: "en", strength: 2 },
                });
                expect(first.isError).toBeFalsy();

                const mismatch = await call("create-collection", {
                    collection: "fr_view",
                    viewOn: "ci_view",
                    pipeline: [],
                    collation: { locale: "fr" },
                });
                expect(mismatch.isError).toBe(true);
                const text = getResponseContent(mismatch.content);
                expect(text).toContain("conflicting collation");
                expect(text).toContain('"ci_view"');
                expect(text).toContain('"locale":"en"');
            });
        });
    },
});
