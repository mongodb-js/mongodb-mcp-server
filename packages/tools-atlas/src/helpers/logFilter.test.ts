import { describe, it, expect } from "vitest";
import { gzipSync } from "node:zlib";
import {
    gunzipLines,
    MAX_LINE_CHARS,
    MAX_RETURNED_CHARS,
    MAX_RETURNED_LINE_CHARS,
    tailMatchingLines,
} from "./logFilter.js";

const gzipStream = (text: string): ReadableStream<Uint8Array> => {
    const buffer = gzipSync(Buffer.from(text));
    return new ReadableStream<Uint8Array>({
        start(controller): void {
            controller.enqueue(new Uint8Array(buffer));
            controller.close();
        },
    });
};

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
    const out: string[] = [];
    for await (const line of lines) {
        out.push(line);
    }
    return out;
}

async function* toAsync(lines: string[]): AsyncGenerator<string> {
    for (const line of lines) {
        yield line;
        await Promise.resolve();
    }
}

const jsonLine = (s: string, c: string, msg = "message"): string => JSON.stringify({ s, c, msg });

describe("tailMatchingLines", () => {
    it("keeps only the last N matches", async () => {
        const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
        const result = await tailMatchingLines(toAsync(lines), {}, 3);
        expect(result.lines).toEqual(["line 7", "line 8", "line 9"]);
    });

    it("filters JSON lines by severity and component", async () => {
        const lines = [
            jsonLine("E", "NETWORK"),
            jsonLine("I", "NETWORK"),
            jsonLine("E", "STORAGE"),
            jsonLine("W", "NETWORK"),
        ];
        const result = await tailMatchingLines(toAsync(lines), { severities: ["E", "W"], components: ["NETWORK"] }, 10);
        expect(result.lines).toEqual([lines[0], lines[3]]);
    });

    it("contains is case-insensitive", async () => {
        const lines = [jsonLine("I", "COMMAND", "Slow Query detected"), jsonLine("I", "COMMAND", "other")];
        const result = await tailMatchingLines(toAsync(lines), { contains: "slow query" }, 10);
        expect(result.lines).toEqual([lines[0]]);
    });

    it("includes non-JSON lines only when no severity/component filter is set", async () => {
        const lines = ["plain text line", jsonLine("E", "NETWORK")];
        const unfiltered = await tailMatchingLines(toAsync(lines), { contains: "line" }, 10);
        expect(unfiltered.lines).toEqual(["plain text line"]);

        const bySeverity = await tailMatchingLines(toAsync(lines), { severities: ["E"] }, 10);
        expect(bySeverity.lines).toEqual([lines[1]]);

        const byComponent = await tailMatchingLines(toAsync(["plain text line"]), { components: ["NETWORK"] }, 10);
        expect(byComponent.lines).toEqual([]);
    });

    it("reports scanned and matched counts", async () => {
        const lines = [jsonLine("E", "A"), jsonLine("I", "A"), jsonLine("E", "A"), jsonLine("E", "A")];
        const result = await tailMatchingLines(toAsync(lines), { severities: ["E"] }, 2);
        expect(result.scanned).toBe(4);
        expect(result.matched).toBe(3);
        expect(result.lines).toHaveLength(2);
    });

    it("drops lines timestamped outside the window and keeps lines without a timestamp", async () => {
        const at = (date: string, msg: string): string => JSON.stringify({ t: { $date: date }, s: "I", c: "A", msg });
        const lines = [
            at("2026-01-01T00:00:00.400Z", "before"),
            at("2026-01-01T00:00:00.500Z", "at start"),
            JSON.stringify({ atype: "authenticate", ts: { $date: "2026-01-01T00:00:01.000+00:00" }, msg: "audit" }),
            "plain text line",
            at("2026-01-01T00:00:01.600Z", "after"),
        ];
        const result = await tailMatchingLines(
            toAsync(lines),
            { startMs: Date.parse("2026-01-01T00:00:00.500Z"), endMs: Date.parse("2026-01-01T00:00:01.500Z") },
            10
        );
        expect(result.lines).toEqual([lines[1], lines[2], lines[3]]);
        expect(result.scanned).toBe(5);
    });
});

describe("tailMatchingLines size caps", () => {
    it("truncates a long line to 8 KiB with a marker", async () => {
        const result = await tailMatchingLines(toAsync(["x".repeat(20 * 1024)]), {}, 10);

        expect(result.lines[0]).toBe("x".repeat(MAX_RETURNED_LINE_CHARS) + "…[truncated]");
        expect(MAX_RETURNED_LINE_CHARS).toBe(8192);
    });

    it("drops the oldest lines to stay within the total cap and reports how many", async () => {
        const lines = Array.from({ length: 40 }, (_, i) => String(i).padStart(2, "0") + "y".repeat(7000));
        const result = await tailMatchingLines(toAsync(lines), {}, 1000);

        const total = result.lines.reduce((sum, line) => sum + line.length, 0);
        expect(total).toBeLessThanOrEqual(MAX_RETURNED_CHARS);
        expect(MAX_RETURNED_CHARS).toBe(131072);
        expect(result.droppedForSize).toBeGreaterThan(0);
        expect(result.lines.length + result.droppedForSize).toBe(40);
        expect(result.lines.at(-1)).toBe(lines[39]);
        expect(result.matched).toBe(40);
    });

    it("reports zero dropped lines when everything fits", async () => {
        const result = await tailMatchingLines(toAsync(["a", "b"]), {}, 10);
        expect(result.droppedForSize).toBe(0);
    });
});

describe("gunzipLines", () => {
    it("yields lines and strips carriage returns", async () => {
        const { lines } = gunzipLines(gzipStream("a\r\nb\nc"));
        expect(await collect(lines)).toEqual(["a", "b", "c"]);
    });

    it("bounds a newline-free line and keeps scanning the following lines", async () => {
        const text = "z".repeat(3 * 1024 * 1024) + "\nnext\nlast\n";
        const { lines } = gunzipLines(gzipStream(text));

        const result = await collect(lines);

        expect(result).toHaveLength(3);
        expect(result[0]).toBe("z".repeat(MAX_LINE_CHARS));
        expect(result.slice(1)).toEqual(["next", "last"]);
        expect(MAX_LINE_CHARS).toBe(1024 * 1024);
    });

    it("stops and reports an abort without throwing", async () => {
        const controller = new AbortController();
        const stalled = new ReadableStream<Uint8Array>({ pull: (): Promise<void> => new Promise<void>(() => {}) });
        const gunzipped = gunzipLines(stalled, { signal: controller.signal });
        setTimeout(() => controller.abort(), 20);

        expect(await collect(gunzipped.lines)).toEqual([]);
        expect(gunzipped.wasAborted()).toBe(true);
    });
});
