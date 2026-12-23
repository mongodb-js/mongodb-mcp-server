import { EJSON } from "bson";
import { isRecord } from "./isRecord.js";

/**
 * Like `EJSON.stringify` in relaxed mode, but an int64 that a JavaScript number
 * cannot hold exactly is written as `{ "$numberLong": "..." }` instead of being rounded.
 *
 * This deviates from the spec, where relaxed format writes every int64 as a plain integer:
 * https://github.com/mongodb/specifications/blob/master/source/extended-json/extended-json.md
 */
export function stringifyRelaxedEJSON(value: unknown): string {
    const relaxed: unknown = EJSON.serialize(value, { relaxed: true });
    const canonical: unknown = EJSON.serialize(value, { relaxed: false });
    return JSON.stringify(keepUnsafeLongs(relaxed, canonical));
}

/** Both arguments are the same value, so they have the same keys at every level. */
function keepUnsafeLongs(relaxed: unknown, canonical: unknown): unknown {
    if (typeof relaxed === "number") {
        const isLong = isRecord(canonical) && "$numberLong" in canonical;
        return isLong && !Number.isSafeInteger(relaxed) ? canonical : relaxed;
    }

    if (Array.isArray(relaxed) && Array.isArray(canonical)) {
        return relaxed.map((item, index) => keepUnsafeLongs(item, canonical[index]));
    }

    if (isRecord(relaxed) && isRecord(canonical)) {
        return Object.fromEntries(
            Object.entries(relaxed).map(([key, item]) => [key, keepUnsafeLongs(item, canonical[key])])
        );
    }

    return relaxed;
}
