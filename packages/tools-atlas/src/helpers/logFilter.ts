import { Readable } from "node:stream";
import { pipeline } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";

export type LogFilter = {
    severities?: string[];
    components?: string[];
    contains?: string;
    /** Inclusive window bounds in epoch milliseconds; lines without a readable timestamp are kept. */
    startMs?: number;
    endMs?: number;
};

// mongod/mongos logs carry `"t":{"$date":...}` and audit logs `"ts":{"$date":...}` near the start of each line.
const TIMESTAMP_PATTERN = /"(?:t|ts)"\s*:\s*\{\s*"\$date"\s*:\s*"([^"]+)"/;
const TIMESTAMP_SEARCH_CHARS = 256;

function lineTimestamp(line: string): number | undefined {
    const match = TIMESTAMP_PATTERN.exec(line.slice(0, TIMESTAMP_SEARCH_CHARS));
    const ms = match?.[1] !== undefined ? Date.parse(match[1]) : Number.NaN;
    return Number.isNaN(ms) ? undefined : ms;
}

type ParsedLogLine = { s?: unknown; c?: unknown };

function parseJsonLine(line: string): ParsedLogLine | undefined {
    if (!line.startsWith("{")) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(line) as unknown;
        return typeof parsed === "object" && parsed !== null ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function matches(line: string, filter: LogFilter & { needle?: string }): boolean {
    if (filter.startMs !== undefined || filter.endMs !== undefined) {
        const ms = lineTimestamp(line);
        if (
            ms !== undefined &&
            ((filter.startMs !== undefined && ms < filter.startMs) || (filter.endMs !== undefined && ms > filter.endMs))
        ) {
            return false;
        }
    }
    if (filter.needle !== undefined && !line.toLowerCase().includes(filter.needle)) {
        return false;
    }
    const hasStructuredFilter = (filter.severities?.length ?? 0) > 0 || (filter.components?.length ?? 0) > 0;
    if (!hasStructuredFilter) {
        return true;
    }
    const parsed = parseJsonLine(line);
    if (!parsed) {
        return false;
    }
    if (filter.severities?.length && !filter.severities.includes(String(parsed.s))) {
        return false;
    }
    if (filter.components?.length && !filter.components.includes(String(parsed.c))) {
        return false;
    }
    return true;
}

export const MAX_RETURNED_LINE_CHARS = 8 * 1024;
export const MAX_RETURNED_CHARS = 128 * 1024;
const TRUNCATION_MARKER = "…[truncated]";

export type TailResult = { lines: string[]; scanned: number; matched: number; droppedForSize: number };

// eslint-disable-next-line max-params -- lines, filter and limit are independent inputs
export async function tailMatchingLines(
    lines: AsyncIterable<string>,
    filter: LogFilter,
    limit: number
): Promise<TailResult> {
    const needle = filter.contains?.toLowerCase();
    const tail: string[] = [];
    let scanned = 0;
    let matched = 0;
    for await (const line of lines) {
        scanned++;
        if (!matches(line, { ...filter, needle })) {
            continue;
        }
        matched++;
        tail.push(
            line.length > MAX_RETURNED_LINE_CHARS ? line.slice(0, MAX_RETURNED_LINE_CHARS) + TRUNCATION_MARKER : line
        );
        if (tail.length > limit) {
            tail.shift();
        }
    }

    let total = tail.reduce((sum, line) => sum + line.length, 0);
    let dropped = 0;
    while (total > MAX_RETURNED_CHARS && tail.length > 1) {
        total -= tail.shift()?.length ?? 0;
        dropped++;
    }
    return { lines: tail, scanned, matched, droppedForSize: dropped };
}

export const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

export const MAX_LINE_CHARS = 1024 * 1024;

export type GunzippedLines = {
    lines: AsyncIterable<string>;
    wasTruncated: () => boolean;
    wasAborted: () => boolean;
};

/**
 * Decompresses a gzip web stream and yields its lines. Reading stops and the underlying streams
 * are destroyed once more than `maxBytes` of decompressed data has been read, when `signal` aborts,
 * or on error. Lines longer than MAX_LINE_CHARS are cut at that length; the excess is discarded.
 */
export function gunzipLines(
    body: ReadableStream<Uint8Array>,
    { maxBytes = MAX_DECOMPRESSED_BYTES, signal }: { maxBytes?: number; signal?: AbortSignal } = {}
): GunzippedLines {
    let truncated = false;
    let aborted = false;

    async function* generate(): AsyncGenerator<string> {
        const source = Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>);
        const gunzip = createGunzip();
        pipeline(source, gunzip, () => {});
        const onAbort = (): void => {
            aborted = true;
            gunzip.destroy();
            source.destroy();
        };
        if (signal?.aborted) {
            onAbort();
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        const decoder = new StringDecoder("utf8");
        let remainder = "";
        let discarding = false;
        let bytesRead = 0;
        try {
            for await (const chunk of gunzip as AsyncIterable<Buffer>) {
                bytesRead += chunk.length;
                const overflow = bytesRead - maxBytes;
                const usable = overflow > 0 ? chunk.subarray(0, chunk.length - overflow) : chunk;
                const parts = decoder.write(usable).split("\n");
                for (const [index, part] of parts.entries()) {
                    const isLast = index === parts.length - 1;
                    const current: string = discarding ? remainder : remainder + part;
                    if (isLast) {
                        discarding = discarding || current.length > MAX_LINE_CHARS;
                        remainder = current.length > MAX_LINE_CHARS ? current.slice(0, MAX_LINE_CHARS) : current;
                        continue;
                    }
                    remainder = "";
                    discarding = false;
                    const line = current.length > MAX_LINE_CHARS ? current.slice(0, MAX_LINE_CHARS) : current;
                    yield line.endsWith("\r") ? line.slice(0, -1) : line;
                }
                if (overflow > 0) {
                    truncated = true;
                    return;
                }
            }
            remainder += decoder.end();
            if (remainder.length > 0) {
                yield remainder;
            }
        } catch (error) {
            if (!aborted) {
                throw error;
            }
        } finally {
            signal?.removeEventListener("abort", onAbort);
            gunzip.destroy();
            source.destroy();
        }
    }

    return { lines: generate(), wasTruncated: () => truncated, wasAborted: () => aborted };
}
