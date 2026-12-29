import {
    getResponseElements,
    getResponseContent,
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    databaseInvalidArgs,
    databaseParameters,
    getDataFromUntrustedContent,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import { describe, expect, it } from "vitest";
import type { ListCollectionsOutput } from "@mongodb-js/mcp-tools-mongodb";
describeWithMongoDB({
    name: "listCollections tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "list-collections",
            description: "List all collections and views for a given database",
            operationType: "metadata",
            parameters: databaseParameters,
        });
        validateThrowsForInvalidArguments({ integration, name: "list-collections", args: databaseInvalidArgs });
        describe("with non-existent database", () => {
            it("returns no collections", async () => {
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: "non-existent" },
                });
                const content = getResponseContent(response.content);
                expect(content).toEqual(
                    'Found 0 collections for the requested database. To create a collection or view, use the "create-collection" tool.'
                );
                // Structured content should have empty array for empty database
                const structuredContent = response.structuredContent as ListCollectionsOutput;
                expect(structuredContent.collections).toEqual([]);
                expect(structuredContent.totalCount).toBe(0);
            });
        });
        describe("with existing database", () => {
            it("returns collections", async () => {
                const mongoClient = integration.mongoClient();
                await mongoClient.db(integration.randomDbName()).createCollection("collection-1");
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: integration.randomDbName() },
                });
                const items = getResponseElements(response.content);
                expect(items).toHaveLength(2);
                expect(items[0]?.text).toEqual("Found 1 collections in the requested database.");
                const { collections: contentData } = JSON.parse(getDataFromUntrustedContent(items[1]?.text ?? "")) as {
                    collections: ListCollectionsOutput["collections"];
                };
                expect(contentData).toEqual([{ name: "collection-1", type: "collection" }]);
                const structuredContent = response.structuredContent as ListCollectionsOutput;
                expect(structuredContent.collections.map((c) => c.name)).toEqual(["collection-1"]);
                expect(structuredContent.totalCount).toBe(1);
                await mongoClient.db(integration.randomDbName()).createCollection("collection-2");
                const response2 = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: integration.randomDbName() },
                });
                const items2 = getResponseElements(response2.content);
                expect(items2).toHaveLength(2);
                expect(items2[0]?.text).toEqual("Found 2 collections in the requested database.");
                const { collections: contentData2 } = JSON.parse(
                    getDataFromUntrustedContent(items2[1]?.text ?? "")
                ) as {
                    collections: ListCollectionsOutput["collections"];
                };
                expect(contentData2.map((c: { name: string }) => c.name)).toIncludeSameMembers([
                    "collection-1",
                    "collection-2",
                ]);
                const structuredContent2 = response2.structuredContent as ListCollectionsOutput;
                expect(structuredContent2.collections.map((c) => c.name)).toIncludeSameMembers([
                    "collection-1",
                    "collection-2",
                ]);
                expect(structuredContent2.totalCount).toBe(2);
            });
        });
        describe("with views and timeseries collections", () => {
            it("returns views with their source and pipeline", async () => {
                const db = integration.mongoClient().db(integration.randomDbName());
                await db.createCollection("src");
                await db.createCollection("v", {
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }, { $set: { when: new Date("2024-01-01T00:00:00Z") } }],
                });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: integration.randomDbName() },
                });
                const expectedView = {
                    name: "v",
                    type: "view",
                    viewOn: "src",
                    pipeline: [{ $match: { a: 1 } }, { $set: { when: { $date: "2024-01-01T00:00:00.000Z" } } }],
                };
                const structuredContent = response.structuredContent as ListCollectionsOutput;
                // The server also lists the internal `system.views` collection, so look entries up by name.
                expect(structuredContent.totalCount).toBe(structuredContent.collections.length);
                expect(structuredContent.collections.find((c) => c.name === "v")).toEqual(expectedView);
                expect(structuredContent.collections.every((c) => typeof c.type === "string")).toBe(true);
                expect(structuredContent.collections.map((c) => c.name)).toContain("system.views");
                expect(structuredContent.collections.find((c) => c.name === "src")).toEqual({
                    name: "src",
                    type: "collection",
                });
                const items = getResponseElements(response.content);
                const { collections } = JSON.parse(getDataFromUntrustedContent(items[1]?.text ?? "")) as {
                    collections: ListCollectionsOutput["collections"];
                };
                expect(collections.find((c) => c.name === "v")).toEqual(expectedView);
                expect(collections.find((c) => c.name === "src")).toEqual({ name: "src", type: "collection" });
            });
            it("includes the collation only when one is set", async () => {
                const db = integration.mongoClient().db(integration.randomDbName());
                await db.createCollection("plain");
                await db.createCollection("ci", { collation: { locale: "en", strength: 2 } });
                await db.createCollection("v_ci", {
                    viewOn: "plain",
                    pipeline: [],
                    collation: { locale: "en", strength: 2 },
                });
                await db.createCollection("v_plain", { viewOn: "plain", pipeline: [] });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: integration.randomDbName() },
                });
                const { collections } = response.structuredContent as ListCollectionsOutput;
                expect(collections.find((c) => c.name === "plain")).not.toHaveProperty("collation");
                expect(collections.find((c) => c.name === "v_plain")).not.toHaveProperty("collation");
                expect(collections.find((c) => c.name === "ci")?.collation).toMatchObject({
                    locale: "en",
                    strength: 2,
                });
                // Server-generated keys such as "version" are not listed, so the collation can be reused as input.
                expect(collections.find((c) => c.name === "ci")?.collation).not.toHaveProperty("version");
                expect(collections.find((c) => c.name === "v_ci")?.collation).not.toHaveProperty("version");
                expect(collections.find((c) => c.name === "v_ci")?.collation).toMatchObject({
                    locale: "en",
                    strength: 2,
                });
            });
            it("reports timeseries collections with type timeseries", async () => {
                await integration
                    .mongoClient()
                    .db(integration.randomDbName())
                    .createCollection("ts", { timeseries: { timeField: "t" } });
                const connectionId = await integration.connectMcpClient();
                const response = await integration.mcpClient().callTool({
                    name: "list-collections",
                    arguments: { connectionId, database: integration.randomDbName() },
                });
                const structuredContent = response.structuredContent as ListCollectionsOutput;
                const ts = structuredContent.collections.find((c) => c.name === "ts");
                expect(ts).toEqual({ name: "ts", type: "timeseries" });
            });
        });
        validateAutoConnectBehavior({
            integration,
            name: "list-collections",
            validation: () => {
                return {
                    args: { database: integration.randomDbName() },
                    expectedResponse: `Found 0 collections for the requested database. To create a collection or view, use the "create-collection" tool.`,
                };
            },
        });
    },
});
