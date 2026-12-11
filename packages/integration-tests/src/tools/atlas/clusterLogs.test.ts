import { ObjectId } from "bson";
import { gzipSync } from "node:zlib";
import { defaultTestConfig, getResponseElements, setupIntegrationTest } from "../../integrationHelpers.js";
import { AtlasTools } from "@mongodb-js/mcp-tools-atlas";
import { assertApiClientIsAvailable } from "./atlasHelpers.js";
import type { Mock } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("mocked atlas-get-cluster-logs", () => {
    const integration = setupIntegrationTest(
        () => ({
            ...defaultTestConfig,
            apiClientId: process.env.MDB_MCP_API_CLIENT_ID || "test-client",
            apiClientSecret: process.env.MDB_MCP_API_CLIENT_SECRET || "test-secret",
            apiBaseUrl: process.env.MDB_MCP_API_BASE_URL ?? "https://cloud-dev.mongodb.com",
        }),
        { tools: AtlasTools }
    );

    let projectId: string;
    let mockDownload: Mock;
    const errorLine = JSON.stringify({ s: "E", c: "NETWORK", msg: "connection reset" });
    const infoLine = JSON.stringify({ s: "I", c: "COMMAND", msg: "ok" });

    beforeEach(() => {
        projectId = new ObjectId().toString();
        const session = integration.mcpServer();
        assertApiClientIsAvailable(session);

        const hostname = "ac-prod-shard-00-00.ab1cd.mongodb.net";
        session.apiClient.getCluster = vi.fn().mockResolvedValue({
            name: "prod",
            paused: false,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M10" } }] }],
        });
        session.apiClient.listGroupProcesses = vi.fn().mockResolvedValue({
            results: [
                {
                    id: `${hostname}:27017`,
                    hostname,
                    userAlias: "prod-shard-00-00.ab1cd.mongodb.net",
                    port: 27017,
                    typeName: "REPLICA_PRIMARY",
                },
            ],
            totalCount: 1,
        });
        mockDownload = vi.fn().mockImplementation(() => {
            const buffer = gzipSync(Buffer.from([infoLine, errorLine].join("\n") + "\n"));
            return Promise.resolve(
                new ReadableStream<Uint8Array>({
                    start(controller): void {
                        controller.enqueue(new Uint8Array(buffer));
                        controller.close();
                    },
                })
            );
        });
        session.apiClient.downloadClusterLog = mockDownload;
    });

    it("returns filtered log lines as untrusted data", async () => {
        const response = await integration.mcpClient().callTool({
            name: "atlas-get-cluster-logs",
            arguments: { projectId, clusterName: "prod", severities: ["E"] },
        });

        expect(response.isError).toBeUndefined();
        const elements = getResponseElements(response.content);
        expect(elements).toHaveLength(2);
        expect(elements[0]?.text).toContain("1 matched");
        expect(elements[1]?.text).toContain("<untrusted-user-data-");
        expect(elements[1]?.text).toContain("connection reset");
        expect(elements[1]?.text).not.toContain('"msg":"ok"');
        expect(mockDownload).toHaveBeenCalled();
    });

    it("explains when the cluster is not dedicated", async () => {
        integration.mcpServer().apiClient.getCluster = vi.fn().mockResolvedValue({
            name: "prod",
            paused: false,
            connectionStrings: { standard: "mongodb://prod-shard-00-00.ab1cd.mongodb.net:27017" },
            replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", electableSpecs: { instanceSize: "M0" } }] }],
        });

        const response = await integration.mcpClient().callTool({
            name: "atlas-get-cluster-logs",
            arguments: { projectId, clusterName: "prod" },
        });

        expect(response.isError).toBeUndefined();
        expect(getResponseElements(response.content)[0]?.text).toContain("dedicated");
        expect(mockDownload).not.toHaveBeenCalled();
    });
});
