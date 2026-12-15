import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { CompositeLogger, Keychain } from "@mongodb-js/mcp-core";
import { MCPConnectionStore, type ConnectionStoreConfig } from "./connectionStore.js";
import { PRECONFIGURED_CONNECTION_ID } from "./connectionRegistry.js";
import { DeviceId } from "../helpers/deviceId.js";

vi.mock("@mongosh/service-provider-node-driver");

const MockNodeDriverServiceProvider = vi.mocked(NodeDriverServiceProvider);

describe("MCPConnectionStore preconfigured dial driver options", () => {
    let store: MCPConnectionStore | undefined;

    function makeStore(options: Partial<ConnectionStoreConfig>): MCPConnectionStore {
        const deviceId = DeviceId.create(new CompositeLogger());
        deviceId.get = vi.fn().mockResolvedValue("test-device-id");
        store = new MCPConnectionStore({
            options: {
                connectionStrings: {},
                maxActiveConnections: 10,
                connectionIdleTimeoutMs: 0,
                transport: "stdio",
                httpHost: "127.0.0.1",
                ...options,
            },
            logger: new CompositeLogger(),
            deviceId,
            keychain: new Keychain(),
        });
        return store;
    }

    async function dialPreconfigured(options: Partial<ConnectionStoreConfig>): Promise<unknown> {
        await makeStore(options).connectPreconfigured();
        expect(MockNodeDriverServiceProvider.connect).toHaveBeenCalledTimes(1);
        return MockNodeDriverServiceProvider.connect.mock.calls[0]?.[1];
    }

    beforeEach(() => {
        MockNodeDriverServiceProvider.connect = vi.fn().mockResolvedValue({ close: vi.fn() });
    });

    afterEach(async () => {
        await store?.closeAll();
        store = undefined;
    });

    it("applies the MCP defaults when nothing is configured", async () => {
        const options = await dialPreconfigured({
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
        });

        expect(options).toMatchObject({
            readPreference: "secondaryPreferred",
            readConcern: { level: "local" },
            writeConcern: { w: "majority" },
        });
    });

    it("applies the configured read preference and write concern", async () => {
        const options = await dialPreconfigured({
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
            readPreference: "primary",
            writeConcern: 1,
        });

        expect(options).toMatchObject({
            readPreference: "primary",
            readConcern: { level: "local" },
            writeConcern: { w: 1 },
        });
    });

    it("applies the configured values when the server config produces driver options", async () => {
        // A configured browser makes the arg-parser emit OIDC driver options,
        // so the dial reaches the manager with explicit driver options.
        const options = await dialPreconfigured({
            connectionStrings: { [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017" },
            browser: "firefox",
            readPreference: "nearest",
            writeConcern: "majority",
        });

        expect(options).toMatchObject({
            oidc: { openBrowser: { command: "firefox" } },
            readPreference: "nearest",
            writeConcern: { w: "majority" },
        });
    });

    it("leaves options set in the connection string to the driver", async () => {
        const options = await dialPreconfigured({
            connectionStrings: {
                [PRECONFIGURED_CONNECTION_ID]: "mongodb://localhost:27017/?readPreference=primaryPreferred&w=2",
            },
            readPreference: "nearest",
            writeConcern: 1,
        });

        expect(options).not.toHaveProperty("readPreference");
        expect(options).not.toHaveProperty("writeConcern");
        expect(options).toMatchObject({ readConcern: { level: "local" } });
    });
});
