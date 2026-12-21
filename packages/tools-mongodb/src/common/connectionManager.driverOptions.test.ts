import { beforeEach, describe, expect, it, vi } from "vitest";
import { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { CompositeLogger } from "@mongodb-js/mcp-core";
import type { ConnectionManagerOptions } from "./connectionManager.js";
import { MCPConnectionManager } from "./connectionManager.js";
import { DeviceId } from "../helpers/deviceId.js";

vi.mock("@mongosh/service-provider-node-driver");

const MockNodeDriverServiceProvider = vi.mocked(NodeDriverServiceProvider);

describe("MCPConnectionManager.connect driver options", () => {
    const logger = new CompositeLogger();
    const deviceId = vi.mocked(DeviceId.create(new CompositeLogger()));

    function buildManager(options: Partial<ConnectionManagerOptions> = {}): MCPConnectionManager {
        deviceId.get = vi.fn().mockResolvedValue("test-device-id");
        return new MCPConnectionManager({
            logger,
            deviceId,
            serverMetadata: { mcpServerName: "MongoDB MCP Server", version: "1.0.0" },
            connectionInfo: { transport: "stdio", httpHost: "127.0.0.1" },
            ...options,
        });
    }

    function connectClientOptions(): unknown {
        const call = MockNodeDriverServiceProvider.connect.mock.calls[0];
        expect(call).toBeDefined();
        return call?.[1];
    }

    beforeEach(() => {
        MockNodeDriverServiceProvider.connect = vi.fn().mockResolvedValue({});
    });

    describe("without explicit driver options", () => {
        it("applies the default read preference, read concern and write concern", async () => {
            await buildManager().connect({ connectionString: "mongodb://localhost:27017" });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "secondaryPreferred",
                readConcern: { level: "local" },
                writeConcern: { w: "majority" },
            });
        });

        it("applies the defaults alongside server-configured driver settings", async () => {
            await buildManager({ driverConfig: { tls: true } }).connect({
                connectionString: "mongodb://localhost:27017",
            });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "secondaryPreferred",
                readConcern: { level: "local" },
                writeConcern: { w: "majority" },
            });
        });
    });

    describe("with explicit driver options", () => {
        it("applies the defaults underneath the explicit options", async () => {
            await buildManager().connect({
                connectionString: "mongodb://localhost:27017",
                driverOptions: { appName: "explicit" },
            });

            expect(connectClientOptions()).toMatchObject({
                appName: "explicit",
                readPreference: "secondaryPreferred",
                readConcern: { level: "local" },
                writeConcern: { w: "majority" },
            });
        });

        it("lets the explicit options override the defaults", async () => {
            await buildManager().connect({
                connectionString: "mongodb://localhost:27017",
                driverOptions: { readPreference: "nearest", writeConcern: { w: 1 } },
            });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "nearest",
                writeConcern: { w: 1 },
            });
        });
    });

    describe("configured overrides", () => {
        it("uses the configured read preference and write concern instead of the defaults", async () => {
            await buildManager({ readPreference: "primary", writeConcern: { w: 1 } }).connect({
                connectionString: "mongodb://localhost:27017",
            });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "primary",
                readConcern: { level: "local" },
                writeConcern: { w: 1 },
            });
        });

        it("lets explicit driver options override the configured values", async () => {
            await buildManager({ readPreference: "primary", writeConcern: { w: 1 } }).connect({
                connectionString: "mongodb://localhost:27017",
                driverOptions: { readPreference: "nearest", writeConcern: { w: 2 } },
            });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "nearest",
                writeConcern: { w: 2 },
            });
        });
    });

    describe("options set in the connection string", () => {
        // Driver options take precedence over connection string options in the
        // Node driver, so a default must not be applied when the connection
        // string already sets the equivalent option.
        it("does not override a read preference set in the connection string", async () => {
            await buildManager({ readPreference: "primary" }).connect({
                connectionString: "mongodb://localhost:27017/?readPreference=nearest",
            });

            const options = connectClientOptions();
            expect(options).not.toHaveProperty("readPreference");
            expect(options).toMatchObject({
                readConcern: { level: "local" },
                writeConcern: { w: "majority" },
            });
        });

        it("does not override a write concern set in the connection string", async () => {
            await buildManager({ writeConcern: { w: 2 } }).connect({
                connectionString: "mongodb://localhost:27017/?w=1&journal=true",
            });

            const options = connectClientOptions();
            expect(options).not.toHaveProperty("writeConcern");
            expect(options).toMatchObject({
                readPreference: "secondaryPreferred",
                readConcern: { level: "local" },
            });
        });

        it("does not override a read concern set in the connection string", async () => {
            await buildManager().connect({
                connectionString: "mongodb://localhost:27017/?readConcernLevel=majority",
            });

            const options = connectClientOptions();
            expect(options).not.toHaveProperty("readConcern");
            expect(options).toMatchObject({
                readPreference: "secondaryPreferred",
                writeConcern: { w: "majority" },
            });
        });

        // The driver combines these modifiers with the client's read
        // preference mode and `w`, so they must not suppress either.
        it.each([
            ["readPreferenceTags", "readPreferenceTags=region:us"],
            ["maxStalenessSeconds", "maxStalenessSeconds=120"],
        ])("keeps the configured read preference when the connection string only sets %s", async (_, query) => {
            await buildManager({ readPreference: "nearest" }).connect({
                connectionString: `mongodb://localhost:27017/?${query}`,
            });

            expect(connectClientOptions()).toMatchObject({ readPreference: "nearest" });
        });

        it.each([
            ["journal", "journal=true"],
            ["wtimeoutMS", "wtimeoutMS=500"],
        ])("keeps the configured write concern when the connection string only sets %s", async (_, query) => {
            await buildManager({ writeConcern: { w: 2 } }).connect({
                connectionString: `mongodb://localhost:27017/?${query}`,
            });

            expect(connectClientOptions()).toMatchObject({ writeConcern: { w: 2 } });
        });

        it("keeps the default read preference and write concern when the connection string only sets modifiers", async () => {
            await buildManager().connect({
                connectionString: "mongodb://localhost:27017/?readPreferenceTags=region:us&journal=true",
            });

            expect(connectClientOptions()).toMatchObject({
                readPreference: "secondaryPreferred",
                writeConcern: { w: "majority" },
            });
        });

        it("matches connection string option names case-insensitively", async () => {
            await buildManager().connect({
                connectionString: "mongodb://localhost:27017/?READPREFERENCE=nearest&W=1",
            });

            const options = connectClientOptions();
            expect(options).not.toHaveProperty("readPreference");
            expect(options).not.toHaveProperty("writeConcern");
        });
    });
});
