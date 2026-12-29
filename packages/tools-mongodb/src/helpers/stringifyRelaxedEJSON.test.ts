import { DBRef, Double, EJSON, Int32, Long, type ObjectId } from "bson";
import { describe, expect, it } from "vitest";
import { stringifyRelaxedEJSON } from "./stringifyRelaxedEJSON.js";

const unsafeLong = Long.fromString("9007199254740993");
const unsafeLongJson = { $numberLong: "9007199254740993" };

describe("stringifyRelaxedEJSON", () => {
    it("keeps an int64 beyond the safe integer range exact, at any depth", () => {
        // DBRef ids can be any BSON type, but the class only accepts an ObjectId.
        const ref = new DBRef("users", unsafeLong as unknown as ObjectId);
        const doc = { a: unsafeLong, list: [unsafeLong, { b: unsafeLong }], ref };

        expect(JSON.parse(stringifyRelaxedEJSON(doc))).toEqual({
            a: unsafeLongJson,
            list: [unsafeLongJson, { b: unsafeLongJson }],
            ref: { $ref: "users", $id: unsafeLongJson },
        });
    });

    it("switches to $numberLong right after the largest and smallest safe integers", () => {
        const doc = {
            max: Long.fromString("9007199254740991"),
            aboveMax: Long.fromString("9007199254740992"),
            min: Long.fromString("-9007199254740991"),
            belowMin: Long.fromString("-9007199254740993"),
        };

        expect(JSON.parse(stringifyRelaxedEJSON(doc))).toEqual({
            max: 9007199254740991,
            aboveMax: { $numberLong: "9007199254740992" },
            min: -9007199254740991,
            belowMin: { $numberLong: "-9007199254740993" },
        });
    });

    it("matches relaxed EJSON for every other value", () => {
        const doc = {
            long: Long.fromNumber(5),
            int: new Int32(7),
            hugeDouble: new Double(1e300),
            date: new Date(0),
            oldDate: new Date(-1),
            nothing: null,
        };

        expect(stringifyRelaxedEJSON(doc)).toBe(EJSON.stringify(doc, { relaxed: true }));
    });
});
