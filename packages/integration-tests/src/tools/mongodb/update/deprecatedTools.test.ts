import { defaultTestConfig, getResponseContent } from "../../../integrationHelpers.js";
import { describeWithMongoDB } from "../../../mongodbHelpers.js";
import { describe, expect, it } from "vitest";

const deprecatedMessage =
    'The rename-collection tool is deprecated and no longer renames collections. Use the update-collection tool with the "newName" argument instead (and "dropTarget" if the target should be replaced).';

describeWithMongoDB({
    name: "rename-collection (deprecated, not registered)",
    fn: (integration) => {
        it("is not in the tool list", async () => {
            const { tools } = await integration.mcpClient().listTools();
            expect(tools.map((t) => t.name)).not.toContain("rename-collection");
            expect(tools.map((t) => t.name)).toContain("update-collection");
        });

        it("answers a call with the deprecation error and renames nothing", async () => {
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

            expect(response.isError).toBe(true);
            expect(getResponseContent(response.content)).toEqual(deprecatedMessage);
            const names = (
                await integration.mongoClient().db(integration.randomDbName()).listCollections().toArray()
            ).map((c) => c.name);
            expect(names).toContain("before");
            expect(names).not.toContain("after");
        });
    },
});

describeWithMongoDB({
    name: "rename-collection (deprecated) when update-collection is disabled",
    fn: (integration) => {
        describe("when called", () => {
            it("gets the usual unknown-tool error, not a pointer to a tool that is unavailable", async () => {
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
                expect(text).not.toContain("deprecated");
                expect(text).not.toContain("update-collection");
                expect(text).toContain("Tool rename-collection not found");
            });
        });
    },
    config: {
        getUserConfig: () => ({ ...structuredClone(defaultTestConfig), disabledTools: ["update-collection"] }),
    },
});
