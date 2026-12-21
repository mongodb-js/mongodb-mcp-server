import { describe, expect, it, vi } from "vitest";
import { Long } from "bson";
import { AggregateTool } from "./aggregate.js";
import { AggregateDBTool } from "./aggregateDB.js";

/**
 * MCP-534: past int32 the server sends the count as int64, which arrives as a
 * `Long`. The old `typeof === "number"` guard rejected that and reported 0.
 *
 * The counting method is private, so these reach it through a prototype-only
 * instance rather than standing up a server.
 */
type CountMethod = (
    config: { aggregationCountTimeoutMs: number },
    params: {
        provider: unknown;
        database: string;
        collection: string;
        pipeline: unknown[];
        operationOptions: Record<string, unknown>;
    }
) => Promise<number | undefined>;

function countWithStubbedResult(
    ToolClass: typeof AggregateTool | typeof AggregateDBTool,
    methodName: string,
    aggregationResult: unknown[]
): Promise<number | undefined> {
    const tool = Object.create(ToolClass.prototype) as Record<string, unknown>;
    tool.getCountPhaseTimeoutOptions = (): Record<string, unknown> => ({});

    // The two tools call one each. Stub both: `operationWithFallback` turns a
    // missing method into `undefined`, which looks just like a real fallback.
    const cursor = { toArray: vi.fn().mockResolvedValue(aggregationResult) };
    const provider = {
        aggregate: vi.fn().mockReturnValue(cursor),
        aggregateDb: vi.fn().mockReturnValue(cursor),
    };

    const method = (tool[methodName] as CountMethod).bind(tool);
    return method(
        { aggregationCountTimeoutMs: 1000 },
        { provider, database: "db", collection: "coll", pipeline: [], operationOptions: {} }
    );
}

const cases = [
    { label: "aggregate", ToolClass: AggregateTool, methodName: "countAggregationResultDocuments" },
    { label: "aggregate-db", ToolClass: AggregateDBTool, methodName: "countAggregationResultDocuments" },
] as const;

describe.each(cases)("$count handling in $label", ({ ToolClass, methodName }) => {
    it("reads a plain number count", async () => {
        const count = await countWithStubbedResult(ToolClass, methodName, [{ totalDocuments: 42 }]);
        expect(count).toBe(42);
    });

    it("reads a Long count instead of silently reporting 0", async () => {
        // Past int32, so it arrives as a Long. This returned 0 before the fix.
        const count = await countWithStubbedResult(ToolClass, methodName, [
            { totalDocuments: Long.fromString("3000000000") },
        ]);
        expect(count).toBe(3000000000);
    });

    it("still reports 0 when the count document is missing", async () => {
        const count = await countWithStubbedResult(ToolClass, methodName, []);
        expect(count).toBe(0);
    });

    it("reports an indeterminate count when the field is not numeric", async () => {
        // Reaches the message as "indeterminable number of documents".
        const count = await countWithStubbedResult(ToolClass, methodName, [{ totalDocuments: "lots" }]);
        expect(count).toBeUndefined();
    });

    it("reports an indeterminate count rather than rounding a Long past 2^53", async () => {
        const count = await countWithStubbedResult(ToolClass, methodName, [
            { totalDocuments: Long.fromString("9007199254740993") },
        ]);
        expect(count).toBeUndefined();
    });
});
