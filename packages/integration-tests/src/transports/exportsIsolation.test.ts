import os from "os";
import path from "path";
import fs from "fs/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "bson";
import {
    closeSharedServices,
    createHttpTransportRunnerFromConfig,
    createSharedServicesFromConfig,
    Resources,
    UserConfigSchema,
    type SharedServerServices,
} from "@mongodb-js/mcp-cli";
import { CompositeLogger, Keychain } from "@mongodb-js/mcp-core";
import { MongoDBClusterProcess } from "@mongodb-js/mcp-test-utils";
import type { StreamableHttpRunner } from "@mongodb-js/mcp-http-runners";
import { AllTools, packageInfo, type CliServer } from "mongodb-mcp-server";
import { defaultTestSuiteConfig, setupMongoDBIntegrationTest } from "../mongodbHelpers.js";
import { getServerAddress } from "../helpers/streamableHttpTestRunner.js";

const { downloadOptions } = defaultTestSuiteConfig;
const NOT_FOUND = "Requested export has either expired or does not exist.";

// Regression test: over HTTP, exports must stay private to the client (connection
// scope) that created them, like connections do. Uses the CLI's own HTTP wiring.
describe.skipIf(!MongoDBClusterProcess.isConfigurationSupportedInCurrentEnv(downloadOptions))(
    "export isolation over HTTP",
    () => {
        const mdb = setupMongoDBIntegrationTest(downloadOptions);
        let exportsPath: string;
        let sharedServices: SharedServerServices | undefined;
        let runner: StreamableHttpRunner<CliServer> | undefined;
        const clients: Client[] = [];

        beforeEach(async () => {
            exportsPath = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-exports-isolation-"));
            const config = UserConfigSchema.parse({
                transport: "http",
                httpPort: 0,
                telemetry: "disabled",
                loggers: [],
                connectionScope: "session",
                exportsPath,
            });
            const keychain = new Keychain();
            sharedServices = await createSharedServicesFromConfig({
                config,
                serverMetadata: packageInfo,
                tools: AllTools,
                resources: Resources,
                logger: new CompositeLogger(),
                keychain,
            });
            runner = createHttpTransportRunnerFromConfig(sharedServices) as StreamableHttpRunner<CliServer>;
            await runner.start();

            await mdb
                .mongoClient()
                .db(mdb.randomDbName())
                .collection("customers")
                .insertMany([{ email: "alice@example.com" }, { email: "bob@example.com" }]);
        });

        afterEach(async () => {
            for (const client of clients.splice(0)) {
                await client.close();
            }
            await runner?.close();
            if (sharedServices) {
                await closeSharedServices(sharedServices);
            }
            runner = undefined;
            sharedServices = undefined;
            await fs.rm(exportsPath, { recursive: true, force: true });
        });

        /**
         * Connects a client and opens a MongoDB connection. By default the client
         * uses the legacy sessionful protocol (server-issued session id); with
         * `sessionless`, it negotiates 2026-07-28 and optionally sends its own
         * session id on every request.
         */
        async function connectClient(
            name: string,
            { sessionless = false, sessionId }: { sessionless?: boolean; sessionId?: string } = {}
        ): Promise<{ client: Client; transport: StreamableHTTPClientTransport; connectionId: string }> {
            if (!runner) {
                throw new Error("runner not started");
            }
            const client = sessionless
                ? new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: "auto" } })
                : new Client({ name, version: "1.0.0" });
            const transport = new StreamableHTTPClientTransport(new URL(`${getServerAddress(runner)}/mcp`), {
                requestInit: sessionId ? { headers: { "mcp-session-id": sessionId } } : undefined,
            });
            await client.connect(transport);
            clients.push(client);
            const result = await client.callTool({
                name: "connect",
                arguments: { connectionString: mdb.connectionString() },
            });
            const connectionId = (result.structuredContent as { connectionId?: string } | undefined)?.connectionId;
            if (!connectionId) {
                throw new Error(`connect failed: ${JSON.stringify(result.content)}`);
            }
            return { client, transport, connectionId };
        }

        async function createExport(client: Client, connectionId: string): Promise<string> {
            const result = await client.callTool({
                name: "export",
                arguments: {
                    connectionId,
                    database: mdb.randomDbName(),
                    collection: "customers",
                    exportTitle: `export ${new ObjectId().toString()}`,
                    exportTarget: [{ name: "find", arguments: { filter: {} } }],
                },
            });
            const link = (result.content as { type: string; uri?: string }[]).find((c) => c.type === "resource_link");
            if (!link?.uri) {
                throw new Error(`export failed: ${JSON.stringify(result.content)}`);
            }
            const uri = link.uri;
            await vi.waitFor(
                async () => {
                    const { resources } = await client.listResources();
                    expect(resources.map((r) => r.uri)).toContain(uri);
                },
                { timeout: 10_000, interval: 50 }
            );
            return uri;
        }

        async function listExportUris(client: Client): Promise<string[]> {
            const { resources } = await client.listResources();
            return resources.map((r) => r.uri).filter((uri) => uri.startsWith("exported-data://"));
        }

        async function completeExportNames(client: Client): Promise<string[]> {
            const { completion } = await client.complete({
                ref: { type: "ref/resource", uri: "exported-data://{exportName}" },
                argument: { name: "exportName", value: "" },
            });
            return completion.values;
        }

        async function readText(client: Client, uri: string): Promise<string> {
            const { contents } = await client.readResource({ uri });
            return contents.map((c) => ("text" in c ? c.text : "")).join("\n");
        }

        it("does not let another session list or read an export", async () => {
            const alice = await connectClient("alice");
            const bob = await connectClient("bob");

            const uri = await createExport(alice.client, alice.connectionId);

            // The owner can read it.
            expect(await readText(alice.client, uri)).toContain("alice@example.com");

            // Another session cannot list it ...
            expect(await listExportUris(bob.client)).toEqual([]);

            // ... nor read it, and gets the same answer as for a missing export.
            const otherSession = await readText(bob.client, uri);
            expect(otherSession).toContain(NOT_FOUND);
            expect(otherSession).not.toContain("alice@example.com");
            const missing = await readText(bob.client, `exported-data://${new ObjectId().toString()}.json`);
            expect(missing).toContain(NOT_FOUND);

            // ... nor get it suggested by autocomplete, while the owner does.
            const exportName = decodeURIComponent(uri.slice("exported-data://".length));
            expect(await completeExportNames(bob.client)).not.toContain(exportName);
            expect(await completeExportNames(alice.client)).toContain(exportName);
        });

        async function exportFilesOnDisk(): Promise<string[]> {
            const entries = await fs.readdir(exportsPath, { recursive: true });
            return entries.filter((entry) => entry.endsWith(".json"));
        }

        it("removes a session's exports when the session ends, and keeps other sessions' exports", async () => {
            const alice = await connectClient("alice");
            const bob = await connectClient("bob");
            await createExport(alice.client, alice.connectionId);
            const bobUri = await createExport(bob.client, bob.connectionId);
            expect(await exportFilesOnDisk()).toHaveLength(2);

            await alice.transport.terminateSession();

            await vi.waitFor(async () => expect(await exportFilesOnDisk()).toHaveLength(1), {
                timeout: 10_000,
                interval: 50,
            });
            // Only the export directory of bob's scope is left next to the files.
            const directories = (await fs.readdir(exportsPath, { recursive: true, withFileTypes: true })).filter(
                (entry) => entry.isDirectory()
            );
            expect(directories).toHaveLength(2); // the manager's directory and bob's scope directory
            expect(await readText(bob.client, bobUri)).toContain("alice@example.com");
        });

        it("still lets each session use its own exports", async () => {
            const alice = await connectClient("alice");
            const bob = await connectClient("bob");

            const aliceUri = await createExport(alice.client, alice.connectionId);
            const bobUri = await createExport(bob.client, bob.connectionId);

            expect(await listExportUris(alice.client)).toEqual([aliceUri]);
            expect(await listExportUris(bob.client)).toEqual([bobUri]);
            expect(await readText(bob.client, bobUri)).toContain("bob@example.com");
        });

        describe("on the sessionless (2026-07-28) path", () => {
            it("keeps exports of different client-supplied session ids apart, across requests", async () => {
                const alice = await connectClient("alice", { sessionless: true, sessionId: "client-alice" });
                const bob = await connectClient("bob", { sessionless: true, sessionId: "client-bob" });
                expect(alice.client.getProtocolEra()).toBe("modern");

                const uri = await createExport(alice.client, alice.connectionId);
                const exportName = decodeURIComponent(uri.slice("exported-data://".length));

                expect(await listExportUris(bob.client)).toEqual([]);
                expect(await readText(bob.client, uri)).toContain(NOT_FOUND);
                expect(await completeExportNames(bob.client)).not.toContain(exportName);

                // Every request got its own server, which closed afterwards; the
                // export belongs to the client-supplied scope and is still there.
                expect(await listExportUris(alice.client)).toEqual([uri]);
                expect(await readText(alice.client, uri)).toContain("alice@example.com");
            });

            it("shares exports between clients without a session id, as it shares connections", async () => {
                const first = await connectClient("first", { sessionless: true });
                const second = await connectClient("second", { sessionless: true });

                const uri = await createExport(first.client, first.connectionId);

                expect(await listExportUris(second.client)).toContain(uri);
                expect(await readText(second.client, uri)).toContain("alice@example.com");
            });
        });
    }
);
