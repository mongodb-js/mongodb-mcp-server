import os from "os";
import path from "path";
import fs from "fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MongoDBClusterProcess } from "@mongodb-js/mcp-test-utils";
import { defaultTestSuiteConfig, setupMongoDBIntegrationTest } from "../mongodbHelpers.js";

const { downloadOptions } = defaultTestSuiteConfig;
const projectRoot = path.resolve(import.meta.dirname, "../../../..");
const serverPath = path.resolve(projectRoot, "packages/mongodb-mcp-server/dist/esm/index.js");

// Exports over the real stdio binary: one client, the unscoped exports manager.
describe.skipIf(!MongoDBClusterProcess.isConfigurationSupportedInCurrentEnv(downloadOptions))(
    "exports over stdio",
    () => {
        const mdb = setupMongoDBIntegrationTest(downloadOptions);
        let tempDir: string;
        let client: Client;
        let transport: StdioClientTransport;
        let listChangedNotifications: number;

        beforeEach(async () => {
            tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-exports-stdio-"));
            await mdb
                .mongoClient()
                .db(mdb.randomDbName())
                .collection("customers")
                .insertMany([{ email: "alice@example.com" }, { email: "bob@example.com" }]);

            transport = new StdioClientTransport({
                command: "node",
                args: [serverPath],
                env: {
                    MDB_MCP_TRANSPORT: "stdio",
                    MDB_MCP_CONNECTION_STRING: "",
                    MDB_MCP_TELEMETRY: "disabled",
                    MDB_MCP_EXPORTS_PATH: path.join(tempDir, "exports"),
                    MDB_MCP_LOG_PATH: path.join(tempDir, "logs"),
                    MDB_MCP_EXPORT_TIMEOUT_MS: "1500",
                    MDB_MCP_EXPORT_CLEANUP_INTERVAL_MS: "200",
                },
            });
            client = new Client({ name: "stdio-exports", version: "1.0.0" });
            listChangedNotifications = 0;
            client.setNotificationHandler("notifications/resources/list_changed", () => {
                listChangedNotifications++;
            });
            await client.connect(transport);
        });

        afterEach(async () => {
            await client?.close();
            await transport?.close();
            await fs.rm(tempDir, { recursive: true, force: true });
        });

        async function listExportUris(): Promise<string[]> {
            const { resources } = await client.listResources();
            return resources.map((r) => r.uri).filter((uri) => uri.startsWith("exported-data://"));
        }

        async function exportFilesOnDisk(): Promise<string[]> {
            const entries = await fs.readdir(path.join(tempDir, "exports"), { recursive: true }).catch(() => []);
            return entries.filter((entry) => entry.endsWith(".json"));
        }

        it("exports, lists, reads, then announces and removes the expired export", async () => {
            const connected = await client.callTool({
                name: "connect",
                arguments: { connectionString: mdb.connectionString() },
            });
            const connectionId = (connected.structuredContent as { connectionId?: string } | undefined)?.connectionId;
            expect(connectionId).toBeDefined();

            const exported = await client.callTool({
                name: "export",
                arguments: {
                    connectionId,
                    database: mdb.randomDbName(),
                    collection: "customers",
                    exportTitle: "customers",
                    exportTarget: [{ name: "find", arguments: { filter: {} } }],
                },
            });
            const uri = (exported.content as { type: string; uri?: string }[]).find(
                (c) => c.type === "resource_link"
            )?.uri;
            expect(uri).toBeDefined();

            // Available: listed, readable, announced, and on disk.
            await vi.waitFor(async () => expect(await listExportUris()).toEqual([uri]), {
                timeout: 5_000,
                interval: 20,
            });
            const { contents } = await client.readResource({ uri: uri ?? "" });
            expect(contents.map((c) => ("text" in c ? c.text : "")).join("\n")).toContain("alice@example.com");
            await vi.waitFor(() => expect(listChangedNotifications).toBeGreaterThanOrEqual(1), {
                timeout: 5_000,
                interval: 20,
            });
            const notificationsWhileAvailable = listChangedNotifications;
            expect(await exportFilesOnDisk()).toHaveLength(1);

            // Expired: the client is told the list changed, and the file is removed.
            await vi.waitFor(
                async () => {
                    expect(await listExportUris()).toEqual([]);
                    expect(listChangedNotifications).toBeGreaterThan(notificationsWhileAvailable);
                    expect(await exportFilesOnDisk()).toEqual([]);
                },
                { timeout: 10_000, interval: 50 }
            );
        });
    }
);
