import { expect, it } from "vitest";
import {
    validateToolMetadata,
    validateThrowsForInvalidArguments,
    getResponseElements,
    getDataFromUntrustedContent,
    connectionIdParameters,
} from "../../../integrationHelpers.js";
import { describeWithMongoDB, validateAutoConnectBehavior } from "../../../mongodbHelpers.js";
import type { LogsOutput } from "@mongodb-js/mcp-tools-mongodb";
describeWithMongoDB({
    name: "logs tool",
    fn: (integration) => {
        validateToolMetadata({
            integration,
            name: "mongodb-logs",
            description:
                "Returns the most recent in-memory log entries (up to ~1024) of the mongod this connection is talking to, using getLog. Has no history or filtering. For dedicated Atlas clusters, use atlas-get-cluster-logs to search older logs, filter by severity/component/text, or read a specific node.",
            operationType: "metadata",
            parameters: [
                ...connectionIdParameters,
                {
                    type: "string",
                    name: "type",
                    description:
                        "The type of logs to return. Global returns all recent log entries, while startupWarnings returns only warnings and errors from when the process started.",
                    required: false,
                },
                {
                    type: "integer",
                    name: "limit",
                    description: "The maximum number of log entries to return.",
                    required: false,
                },
            ],
        });
        validateThrowsForInvalidArguments({
            integration,
            name: "mongodb-logs",
            args: [{ type: 123 }, { type: "something" }, { limit: 0 }, { limit: true }, { limit: 1025 }],
        });
        it("should return global logs", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "mongodb-logs",
                arguments: { connectionId },
            });
            const elements = getResponseElements(response);
            expect(elements).toHaveLength(2);
            expect(elements[1]?.text).toContain("<untrusted-user-data-");
            const logs = getDataFromUntrustedContent(elements[1]?.text ?? "").split("\n");
            // Default limit is 50
            expect(logs.length).toBeLessThanOrEqual(50);
            // Expect at least one log entry
            expect(logs.length).toBeGreaterThan(1);
            expect(elements[0]?.text).toMatch(/Found: \d+ messages/);
            const totalMessages = parseInt(elements[0]?.text.match(/Found: (\d+) messages/)?.[1] ?? "0", 10);
            expect(totalMessages).toBeGreaterThanOrEqual(logs.length);
            if (totalMessages > logs.length) {
                expect(elements[0]?.text).toContain(`(showing only the first ${logs.length})`);
            }
            for (const message of logs) {
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                const log = JSON.parse(message ?? "{}");
                expect(log).toHaveProperty("t");
                expect(log).toHaveProperty("msg");
            }
            // Validate structured content
            const structuredContent = response.structuredContent as LogsOutput;
            expect(structuredContent.logs).toEqual(logs);
            expect(structuredContent.shownCount).toBe(logs.length);
            expect(structuredContent.totalLinesWritten).toBe(totalMessages);
        });
        it("should return startupWarnings logs", async () => {
            const connectionId = await integration.connectMcpClient();
            const response = await integration.mcpClient().callTool({
                name: "mongodb-logs",
                arguments: { connectionId, type: "startupWarnings" },
            });
            const elements = getResponseElements(response);
            expect(elements).toHaveLength(2);
            expect(elements[1]?.text).toContain("<untrusted-user-data-");
            const logs = getDataFromUntrustedContent(elements[1]?.text ?? "").split("\n");
            // Default limit is 50
            expect(logs.length).toBeLessThanOrEqual(50);
            // Expect at least one log entry
            expect(logs.length).toBeGreaterThan(1);
            for (const message of logs) {
                const log = JSON.parse(message ?? "{}") as {
                    tags: string[];
                };
                expect(log).toHaveProperty("t");
                expect(log).toHaveProperty("msg");
                expect(log).toHaveProperty("tags");
                expect(log.tags).toContain("startupWarnings");
            }
            // Validate structured content
            const structuredContent = response.structuredContent as LogsOutput;
            expect(structuredContent.logs).toEqual(logs);
            expect(structuredContent.shownCount).toBe(logs.length);
            expect(structuredContent.totalLinesWritten).toBeGreaterThanOrEqual(logs.length);
        });
        validateAutoConnectBehavior({
            integration,
            name: "mongodb-logs",
            validation: () => {
                return {
                    args: {},
                    validate: (content): void => {
                        const elements = getResponseElements(content);
                        expect(elements.length).toBeLessThanOrEqual(51);
                        expect(elements[0]?.text).toMatch(/Found: \d+ messages/);
                    },
                };
            },
        });
    },
});
