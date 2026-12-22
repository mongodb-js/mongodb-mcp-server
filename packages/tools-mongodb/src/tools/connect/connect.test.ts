import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { ConnectTool } from "./connect.js";

type ResolveTelemetryMetadata = (
    args: { connectionString: string },
    context: { result: CallToolResult }
) => Promise<Record<string, unknown>>;

// Building the full tool needs a server and a connection registry, so create the
// instance without running the constructor and stub only what the metadata
// resolution reads.
function setup(): { resolveTelemetryMetadata: ResolveTelemetryMetadata; peekConnection: ReturnType<typeof vi.fn> } {
    const peekConnection = vi.fn().mockResolvedValue(undefined);
    const tool = Object.create(ConnectTool.prototype) as Record<string, unknown>;
    tool.peekConnection = peekConnection;
    tool.getConnectionInfoMetadata = (): Record<string, unknown> => ({});
    return {
        resolveTelemetryMetadata: (tool.resolveTelemetryMetadata as ResolveTelemetryMetadata).bind(tool),
        peekConnection,
    };
}

const args = { connectionString: "mongodb://localhost:27017" };

describe("ConnectTool telemetry metadata", () => {
    it("reports the connectionId from a successful result", async () => {
        const { resolveTelemetryMetadata, peekConnection } = setup();

        const metadata = await resolveTelemetryMetadata(args, {
            result: { content: [{ type: "text", text: "ok" }], structuredContent: { connectionId: "conn-1" } },
        });

        expect(metadata).toEqual({ connection_id: "conn-1" });
        expect(peekConnection).toHaveBeenCalledWith("conn-1");
    });

    it("resolves without throwing for an error result, which carries no structuredContent", async () => {
        const { resolveTelemetryMetadata, peekConnection } = setup();

        const metadata = await resolveTelemetryMetadata(args, {
            result: { content: [{ type: "text", text: "Error running connect: boom" }], isError: true },
        });

        expect(metadata).toEqual({});
        expect(peekConnection).toHaveBeenCalledWith(undefined);
    });
});
