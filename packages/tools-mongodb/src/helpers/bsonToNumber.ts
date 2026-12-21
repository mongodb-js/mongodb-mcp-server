import { Double, Int32, Long, Timestamp } from "bson";

/**
 * Converts a BSON numeric value to a JavaScript number, or `undefined` if it
 * cannot be represented exactly.
 *
 * The service provider reads with `promoteLongs: false`, so an int64 from the
 * server arrives as a `Long`. That breaks `typeof value === "number"` guards and
 * fails `z.number()` output schemas.
 *
 * Returns `undefined` rather than an approximation, so callers must tell it
 * apart from zero. Not handled, each deliberately:
 *
 * - A `Long` beyond 2^53, which a number cannot hold exactly. Compass and
 *   mongosh keep these string-backed; use `bsonToJson` if you need the value.
 * - `Timestamp`, which extends `Long` but packs two fields into its 64 bits.
 * - `Decimal128`, whose point is precision a number cannot hold.
 */
export function bsonToNumber(value: unknown): number | undefined {
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : undefined;
    }

    // Before the `Long` branch: `Timestamp` is a subclass of `Long`.
    if (value instanceof Timestamp) {
        return undefined;
    }

    if (Long.isLong(value)) {
        const asNumber = value.toNumber();
        // `toNumber` rounds silently, so check it round-trips.
        return String(asNumber) === value.toString() ? asNumber : undefined;
    }

    if (value instanceof Int32 || value instanceof Double) {
        return bsonToNumber(value.valueOf());
    }

    return undefined;
}
