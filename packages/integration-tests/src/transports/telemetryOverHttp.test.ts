import { spawn } from "node:child_process";
import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { useClearEnvironment, useMockTelemetry } from "@mongodb-js/mcp-test-utils";
import { afterEach, describe, expect, it } from "vitest";

import { environmentWith } from "../helpers/useBinaryServer.js";

const projectRoot = path.resolve(import.meta.dirname, "../../../..");
const serverPath = path.resolve(projectRoot, "packages/mongodb-mcp-server/dist/esm/index.js");

const STARTUP_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 30_000;

type HttpBinary = {
    /** Base address of the running server, e.g. `http://127.0.0.1:54321`. */
    address: string;
    /** Sends SIGTERM and waits for the process to exit (the server flushes telemetry on shutdown). */
    stop: () => Promise<void>;
};

/** Spawns the built server binary over HTTP on a random port and resolves once it reports its address. */
function startHttpBinary({ env }: { env: Record<string, string> }): Promise<HttpBinary> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [
                serverPath,
                "--transport",
                "http",
                "--httpHost",
                "127.0.0.1",
                "--httpPort",
                "0",
                "--telemetry",
                "enabled",
                "--loggers",
                "stderr",
                "--disabledTools",
                "atlas-local",
            ],
            { env: environmentWith(env), stdio: ["ignore", "ignore", "pipe"] }
        );

        const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
        const stop = async (): Promise<void> => {
            if (child.exitCode !== null || child.signalCode !== null) {
                return;
            }
            child.kill("SIGTERM");
            const killTimer = setTimeout(() => child.kill("SIGKILL"), EXIT_TIMEOUT_MS);
            await exited;
            clearTimeout(killTimer);
        };

        let stderr = "";
        let settled = false;
        const timer = setTimeout(() => {
            settled = true;
            child.kill("SIGKILL");
            reject(new Error(`HTTP server did not report an address within ${STARTUP_TIMEOUT_MS}ms:\n${stderr}`));
        }, STARTUP_TIMEOUT_MS);

        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
            const match = /Http server started on address: (https?:\/\/[^\s"',]+)/.exec(stderr);
            if (match?.[1] && !settled) {
                settled = true;
                clearTimeout(timer);
                resolve({ address: match[1], stop });
            }
        });
        child.once("exit", (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(`HTTP server exited early with code ${String(code)}:\n${stderr}`));
            }
        });
    });
}

describe("telemetry over the HTTP transport (built binary)", () => {
    useClearEnvironment("MDB_MCP_");
    useClearEnvironment("DO_NOT_TRACK");
    const telemetry = useMockTelemetry();

    let binary: HttpBinary | undefined;
    afterEach(async () => {
        await binary?.stop();
        binary = undefined;
    });

    async function callListConnections(address: string, headers?: Record<string, string>): Promise<void> {
        const client = new Client({ name: "telemetry-http-test", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
            requestInit: headers ? { headers } : undefined,
        });
        try {
            await client.connect(transport);
            const result = await client.callTool({ name: "list-connections", arguments: {} });
            expect(result.isError).toBeFalsy();
        } finally {
            await client.close().catch(() => undefined);
        }
    }

    it("labels tool and server events with mdbmcp by default", async () => {
        binary = await startHttpBinary({ env: { MDB_MCP_API_BASE_URL: telemetry.baseUrl } });

        await callListConnections(binary.address);
        await binary.stop();

        const toolEvent = await telemetry.waitForEvent(
            (e) => e.properties.component === "tool" && e.properties.command === "list-connections"
        );
        expect(toolEvent.source).toBe("mdbmcp");

        const serverEvent = await telemetry.waitForEvent((e) => e.properties.component === "server");
        expect(serverEvent.source).toBe("mdbmcp");

        expect(telemetry.received.every((e) => e.source === "mdbmcp")).toBe(true);
    });

    it("labels tool and server events with the configured source", async () => {
        binary = await startHttpBinary({
            env: { MDB_MCP_API_BASE_URL: telemetry.baseUrl, MDB_MCP_TELEMETRY_SOURCE: "atlasmcp" },
        });

        await callListConnections(binary.address);
        await binary.stop();

        const toolEvent = await telemetry.waitForEvent(
            (e) => e.properties.component === "tool" && e.properties.command === "list-connections"
        );
        expect(toolEvent.source).toBe("atlasmcp");

        const serverEvent = await telemetry.waitForEvent((e) => e.properties.component === "server");
        expect(serverEvent.source).toBe("atlasmcp");

        expect(telemetry.received.every((e) => e.source === "atlasmcp")).toBe(true);
    });

    it("rejects a request that tries to override the source and never sends it", async () => {
        binary = await startHttpBinary({
            env: { MDB_MCP_API_BASE_URL: telemetry.baseUrl, MDB_MCP_ALLOW_REQUEST_OVERRIDES: "true" },
        });

        await expect(
            callListConnections(binary.address, { "x-mongodb-mcp-telemetry-source": "evil" })
        ).rejects.toThrow();

        // A well-formed request on the same server still works and keeps the configured label.
        await callListConnections(binary.address);
        await binary.stop();

        await telemetry.waitForEvent(
            (e) => e.properties.component === "tool" && e.properties.command === "list-connections"
        );
        expect(telemetry.received.some((e) => e.source === "evil")).toBe(false);
        expect(telemetry.received.every((e) => e.source === "mdbmcp")).toBe(true);
    });
});
