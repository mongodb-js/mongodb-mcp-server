import { describe, expect, it, vi } from "vitest";
import { Long } from "bson";
import { z } from "zod";
import { CountTool } from "./count.js";

/**
 * MCP-534: `countDocuments` looks driver-side but runs a `$sum` aggregation and
 * returns the server's value unconverted. Past int32 that is a `Long`, which
 * fails the `z.number()` output schema and errors the tool.
 */
type Execute = (
    args: Record<string, unknown>,
    context: Record<string, unknown>
) => Promise<{ content: { text: string }[]; structuredContent: { count: number } }>;

function setup(countResult: unknown): Execute {
    const tool = Object.create(CountTool.prototype) as Record<string, unknown>;
    tool.resolveConnection = vi.fn().mockResolvedValue({
        countDocuments: vi.fn().mockResolvedValue(countResult),
    });
    tool.getOperationOptions = vi.fn().mockResolvedValue({});
    tool.assertMqlIsAllowed = vi.fn();
    tool.resolveConfig = vi.fn().mockReturnValue({});
    tool.server = { config: { indexCheck: false }, logger: { debug: vi.fn() } };
    return (tool.execute as Execute).bind(tool);
}

const args = { connectionId: "c", database: "db", collection: "coll", query: undefined };
const context = { request: {} };

describe("count tool with a Long count", () => {
    it("returns a plain number unchanged", async () => {
        const result = await setup(42)(args, context);
        expect(result.structuredContent.count).toBe(42);
        expect(result.content[0]?.text).toContain("Found 42 documents");
    });

    it("converts a Long count so the output schema accepts it", async () => {
        // Past int32, so it arrives as a Long.
        const result = await setup(Long.fromString("3000000000"))(args, context);

        expect(result.structuredContent.count).toBe(3000000000);
        expect(typeof result.structuredContent.count).toBe("number");
        expect(result.content[0]?.text).toContain("Found 3000000000 documents");

        // What the SDK validates against.
        expect(z.object({ count: z.number() }).safeParse(result.structuredContent).success).toBe(true);
    });

    it("would have failed schema validation before the fix", () => {
        // Guards the premise: if Zod started accepting a Long, the test above
        // would pass for the wrong reason.
        const raw = { count: Long.fromString("3000000000") };
        expect(z.object({ count: z.number() }).safeParse(raw).success).toBe(false);
    });
});
