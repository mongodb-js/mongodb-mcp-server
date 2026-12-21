import { describe, expect, it } from "vitest";
import { Decimal128, Double, Int32, Long, Timestamp } from "bson";
import { bsonToNumber } from "./bsonToNumber.js";

describe("bsonToNumber", () => {
    describe("plain JavaScript numbers", () => {
        it("passes an integer through unchanged", () => {
            expect(bsonToNumber(42)).toBe(42);
        });

        it("passes zero through rather than treating it as absent", () => {
            expect(bsonToNumber(0)).toBe(0);
        });

        it("passes a float through unchanged", () => {
            expect(bsonToNumber(10.5)).toBe(10.5);
        });

        it("rejects NaN and Infinity", () => {
            expect(bsonToNumber(NaN)).toBeUndefined();
            expect(bsonToNumber(Infinity)).toBeUndefined();
            expect(bsonToNumber(-Infinity)).toBeUndefined();
        });
    });

    describe("BSON numeric types", () => {
        it("converts a Long, which a bare typeof check would discard", () => {
            // The reason this helper exists: `typeof Long === "object"`.
            const value = Long.fromString("42");
            expect(typeof value).toBe("object");
            expect(bsonToNumber(value)).toBe(42);
        });

        it("converts a Long beyond the int32 range, the realistic failure case", () => {
            // Past 2^31 so it arrives as a Long, but inside the safe range so the
            // conversion is exact.
            const value = Long.fromString("3000000000");
            expect(bsonToNumber(value)).toBe(3000000000);
        });

        it("converts Int32", () => {
            expect(bsonToNumber(new Int32(42))).toBe(42);
        });

        it("converts Double", () => {
            expect(bsonToNumber(new Double(10.5))).toBe(10.5);
        });
    });

    describe("values that are not numbers", () => {
        it.each([
            ["undefined", undefined],
            ["null", null],
            ["a string", "42"],
            ["a boolean", true],
            ["an object", { count: 1 }],
            ["an array", [1]],
        ])("returns undefined for %s", (_label, value) => {
            expect(bsonToNumber(value)).toBeUndefined();
        });

        it("returns undefined for Decimal128 rather than a lossy number", () => {
            expect(bsonToNumber(Decimal128.fromString("1.5"))).toBeUndefined();
        });
    });

    describe("refusing to lose information", () => {
        it("returns undefined for a Long past MAX_SAFE_INTEGER rather than rounding", () => {
            // 2^53 + 1. `Long.toNumber()` returns ...992 with no sign anything
            // was lost, so this refuses rather than report a wrong number.
            const value = Long.fromString("9007199254740993");
            expect(value.toNumber()).toBe(9007199254740992);
            expect(bsonToNumber(value)).toBeUndefined();
        });

        it("accepts a Long exactly at MAX_SAFE_INTEGER", () => {
            const value = Long.fromString(String(Number.MAX_SAFE_INTEGER));
            expect(bsonToNumber(value)).toBe(Number.MAX_SAFE_INTEGER);
        });

        it("accepts a large negative Long still inside the safe range", () => {
            const value = Long.fromString(String(Number.MIN_SAFE_INTEGER));
            expect(bsonToNumber(value)).toBe(Number.MIN_SAFE_INTEGER);
        });

        it("rejects Timestamp, which Long.isLong accepts", () => {
            // Timestamp extends Long, so `Long.isLong` alone would let one
            // through and read its two packed fields as one number.
            const ts = Timestamp.fromString("123456789", 10);
            expect(Long.isLong(ts)).toBe(true);
            expect(bsonToNumber(ts)).toBeUndefined();
        });
    });
});
