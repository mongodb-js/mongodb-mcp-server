import { defaultTestConfig, getResponseContent } from "../../../integrationHelpers.js";
import { describeWithMongoDB } from "../../../mongodbHelpers.js";
import { describe, expect, it } from "vitest";

describeWithMongoDB({
    name: "rename-collection (deprecated, not registered)",
    fn: (integration) => {
        it("is not in the tool list", async () => {
            const { tools } = await integration.mcpClient().listTools();
            expect(tools.map((t) => t.name)).not.toContain("rename-collection");
            expect(tools.map((t) => t.name)).toContain("update-collection");
        });

        it("redirects a call to update-collection as a rename", async () => {
            await integration.mongoClient().db(integration.randomDbName()).collection("before").insertOne({ v: 1 });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "rename-collection",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "before",
                    newName: "after",
                },
            });

            expect(response.isError).toBeFalsy();
            expect(getResponseContent(response.content)).toEqual(
                `Collection "before" renamed to "after" in database "${integration.randomDbName()}".`
            );
            // The shape rename-collection had, not update-collection's.
            expect(response.structuredContent).toEqual({
                database: integration.randomDbName(),
                oldCollection: "before",
                newCollection: "after",
                renamed: true,
            });
            const names = (
                await integration.mongoClient().db(integration.randomDbName()).listCollections().toArray()
            ).map((c) => c.name);
            expect(names).toContain("after");
            expect(names).not.toContain("before");
        });

        it("passes dropTarget on", async () => {
            const db = integration.mongoClient().db(integration.randomDbName());
            await db.collection("before").insertOne({ v: 1 });
            await db.collection("after").insertOne({ v: 2 });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "rename-collection",
                arguments: {
                    connectionId,
                    database: integration.randomDbName(),
                    collection: "before",
                    newName: "after",
                    dropTarget: true,
                },
            });

            expect(response.isError).toBeFalsy();
            expect(await db.collection("after").find().toArray()).toEqual([expect.objectContaining({ v: 1 })]);
        });

        it.each([
            ["the source is missing", "missing", "other", false],
            ["the target exists", "before", "after", false],
            ["the connection is unknown", "before", "other", true],
        ])("reports renamed: false when %s", async (_name, collection, newName, unknownConnection) => {
            const db = integration.mongoClient().db(integration.randomDbName());
            await db.collection("before").insertOne({ v: 1 });
            await db.collection("after").insertOne({ v: 2 });
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "rename-collection",
                arguments: {
                    connectionId: unknownConnection ? "unknown" : connectionId,
                    database: integration.randomDbName(),
                    collection,
                    newName,
                },
            });

            expect(response.isError).toBe(true);
            expect(response.structuredContent).toEqual({
                database: integration.randomDbName(),
                oldCollection: collection,
                newCollection: newName,
                renamed: false,
            });
        });
    },
});

describeWithMongoDB({
    name: "rename-collection (deprecated) when update-collection is disabled",
    fn: (integration) => {
        describe("when called", () => {
            it("gets the usual unknown-tool error, and renames nothing", async () => {
                const connectionId = await integration.connectMcpClient();
                let text: string;
                try {
                    const response = await integration.mcpClient().callTool({
                        name: "rename-collection",
                        arguments: { connectionId, database: "db", collection: "a", newName: "b" },
                    });
                    expect(response.isError).toBe(true);
                    text = getResponseContent(response.content);
                } catch (error) {
                    text = (error as Error).message;
                }
                expect(text).toContain("Tool rename-collection not found");
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...structuredClone(defaultTestConfig), disabledTools: ["update-collection"] }),
    },
});
