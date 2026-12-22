import { CompositeLogger } from "@mongodb-js/mcp-core";
import { useMockTelemetry } from "@mongodb-js/mcp-test-utils";
import { DeviceId } from "@mongodb-js/mcp-tools-mongodb";
import { beforeAll, describe, expect, it } from "vitest";

import { connectClient } from "./helpers/connectClient.js";
import { expectToolEvent } from "./helpers/expectToolEvent.js";
import { useBinaryServer } from "./helpers/useBinaryServer.js";

const SERVER_ARGS = ["--disabledTools", "atlas-local", "--loggers", "mcp"];

let actualDeviceId: string;

describe("telemetry over the AI SDK MCP client", () => {
    const telemetry = useMockTelemetry();

    beforeAll(async () => {
        const deviceId = DeviceId.create(new CompositeLogger());
        actualDeviceId = await deviceId.get();
        deviceId.close();
    });

    describe("with telemetry enabled", () => {
        const server = useBinaryServer({ telemetry, args: SERVER_ARGS });

        it("delivers a success tool event for a tool call", async () => {
            const client = await connectClient(server);

            const result = await client.callTool({ name: "list-connections", arguments: {} });
            expect(result.isError).toBe(false);

            // Closing the client closes stdin, making the server flush telemetry on shutdown.
            await client.close();

            const event = await telemetry.waitForEvent(
                (e) => e.properties.component === "tool" && e.properties.command === "list-connections"
            );
            expectToolEvent(event, { command: "list-connections", result: "success", deviceId: actualDeviceId });
        });

        it("delivers a failure tool event for a tool call that fails", async () => {
            const client = await connectClient(server);

            const result = await client.callTool({
                name: "find",
                arguments: { database: "db", collection: "coll", connectionId: "missing" },
            });
            expect(result.isError).toBe(true);

            await client.close();

            const event = await telemetry.waitForEvent(
                (e) => e.properties.component === "tool" && e.properties.command === "find"
            );
            expectToolEvent(event, {
                command: "find",
                result: "failure",
                deviceId: actualDeviceId,
                extraKeys: ["connection_id"],
            });
            expect(event.properties.connection_id).toBe("missing");
        });

        it("delivers one tool event per tool call", async () => {
            const client = await connectClient(server);

            await client.callTool({ name: "list-connections", arguments: {} });
            await client.callTool({ name: "list-databases", arguments: { connectionId: "missing" } });
            await client.close();

            const listConnections = await telemetry.waitForEvent((e) => e.properties.command === "list-connections");
            const listDatabases = await telemetry.waitForEvent((e) => e.properties.command === "list-databases");
            expectToolEvent(listConnections, {
                command: "list-connections",
                result: "success",
                deviceId: actualDeviceId,
            });
            expectToolEvent(listDatabases, {
                command: "list-databases",
                result: "failure",
                deviceId: actualDeviceId,
                extraKeys: ["connection_id"],
            });
            expect(listDatabases.properties.connection_id).toBe("missing");

            const toolEvents = telemetry.received.filter((e) => e.properties.component === "tool");
            expect(toolEvents).toHaveLength(2);
        });
    });

    describe("with a custom telemetry source", () => {
        const server = useBinaryServer({
            telemetry,
            args: SERVER_ARGS,
            env: { MDB_MCP_TELEMETRY_SOURCE: "atlasmcp" },
        });

        it("labels tool and server events with the configured source", async () => {
            const client = await connectClient(server);

            const result = await client.callTool({ name: "list-connections", arguments: {} });
            expect(result.isError).toBe(false);

            await client.close();

            const toolEvent = await telemetry.waitForEvent(
                (e) => e.properties.component === "tool" && e.properties.command === "list-connections"
            );
            expectToolEvent(toolEvent, {
                command: "list-connections",
                result: "success",
                deviceId: actualDeviceId,
                source: "atlasmcp",
            });

            const serverEvent = await telemetry.waitForEvent((e) => e.properties.component === "server");
            expect(serverEvent.source).toBe("atlasmcp");

            expect(telemetry.received.every((e) => e.source === "atlasmcp")).toBe(true);
        });
    });

    describe("with telemetry disabled", () => {
        const server = useBinaryServer({ telemetry, args: ["--telemetry", "disabled", ...SERVER_ARGS] });

        it("does not deliver tool events", async () => {
            const client = await connectClient(server);

            const result = await client.callTool({ name: "list-connections", arguments: {} });
            expect(result.isError).toBe(false);

            await client.close();
            expect(telemetry.received).toEqual([]);
        });
    });
});
