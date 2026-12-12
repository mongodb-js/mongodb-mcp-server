import { EventEmitter } from "events";
import { describe, expect, it, vi } from "vitest";
import { ExportedData } from "./exportedData.js";
import type { CliServer } from "@mongodb-js/mcp-cli";
import { ExportsManager, type ExportsRegistry } from "@mongodb-js/mcp-tools-mongodb";

/**
 * A minimal CliServer surface that ExportedData reads off the host. By default
 * the exportsManager is an initialized EventEmitter with the ExportsManager
 * prototype (so `instanceof` holds and listener counts are tracked, without
 * starting the cleanup timer).
 */
function makeServer(
    exportsManager: EventEmitter | ExportsRegistry = Object.setPrototypeOf(
        new EventEmitter(),
        ExportsManager.prototype
    ) as EventEmitter
): { server: CliServer; exportsManager: EventEmitter | ExportsRegistry } {
    const server = {
        mcpServer: { registerResource: vi.fn() },
        exportsManager,
        sendResourceListChanged: vi.fn(),
        sendResourceUpdated: vi.fn(),
    } as unknown as CliServer;
    return { server, exportsManager };
}

describe("ExportedData resource", () => {
    it("registers export listeners on the shared exportsManager for long-lived transports (stdio)", () => {
        const { server, exportsManager } = makeServer() as { server: CliServer; exportsManager: EventEmitter };
        new ExportedData({ server }).register(server);

        expect(exportsManager.listenerCount("export-available")).toBe(1);
        expect(exportsManager.listenerCount("export-expired")).toBe(1);
    });

    it("does not register export listeners for transport-scoped servers (HTTP)", () => {
        const { server, exportsManager } = makeServer() as { server: CliServer; exportsManager: EventEmitter };
        new ExportedData({ server, transportRequest: { headers: {} } }).register(server);

        expect(exportsManager.listenerCount("export-available")).toBe(0);
        expect(exportsManager.listenerCount("export-expired")).toBe(0);
    });

    it("does not subscribe to a scoped exports view, which emits no events", () => {
        const view = { availableExports: [], readExport: vi.fn(), createJSONExport: vi.fn(), release: vi.fn() };
        const { server } = makeServer(view);

        expect(() => new ExportedData({ server }).register(server)).not.toThrow();
    });
});
