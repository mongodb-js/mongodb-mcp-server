import { EventEmitter } from "events";
import { describe, expect, it, vi } from "vitest";
import { ExportedData } from "./exportedData.js";
import type { CliServer } from "@mongodb-js/mcp-cli";
import type { ExportsRegistry } from "@mongodb-js/mcp-tools-mongodb";

/**
 * A minimal CliServer surface that ExportedData reads off the host: an exports
 * view whose `events` is a real EventEmitter, so listener counts are tracked.
 */
function makeServer(): { server: CliServer; events: EventEmitter } {
    const events = new EventEmitter();
    const exportsRegistry = {
        availableExports: [],
        readExport: vi.fn(),
        createJSONExport: vi.fn(),
        close: vi.fn(),
        events,
    } as unknown as ExportsRegistry;
    const server = {
        mcpServer: { registerResource: vi.fn() },
        exportsRegistry,
        sendResourceListChanged: vi.fn(),
        sendResourceUpdated: vi.fn(),
    } as unknown as CliServer;
    return { server, events };
}

describe("ExportedData resource", () => {
    it("subscribes to export events for long-lived transports (stdio)", () => {
        const { server, events } = makeServer();
        new ExportedData({ server }).register(server);

        expect(events.listenerCount("export-available")).toBe(1);
        expect(events.listenerCount("export-expired")).toBe(1);
    });

    it("does not subscribe to export events for transport-scoped servers (HTTP)", () => {
        const { server, events } = makeServer();
        new ExportedData({ server, transportRequest: { headers: {} } }).register(server);

        expect(events.listenerCount("export-available")).toBe(0);
        expect(events.listenerCount("export-expired")).toBe(0);
    });
});
