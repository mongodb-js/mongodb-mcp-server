import { describe, expect, it } from "vitest";
import { commaSeparatedToArray } from "./configUtils.js";
import { UserConfigSchema } from "./userConfig.js";

describe("commaSeparatedToArray", () => {
    it("returns undefined for undefined", () => {
        expect(commaSeparatedToArray(undefined)).toBeUndefined();
    });

    it("splits and trims a comma-separated string", () => {
        expect(commaSeparatedToArray(" a, b ,,c ")).toEqual(["a", "b", "c"]);
    });

    it("splits a single-element array", () => {
        expect(commaSeparatedToArray(["a,b"])).toEqual(["a", "b"]);
    });

    it("returns multi-element arrays as-is", () => {
        expect(commaSeparatedToArray(["a", "b,c"])).toEqual(["a", "b,c"]);
    });

    it.each([null, 5, [null], [5], ["a", 5]])("passes through invalid value %j untouched", (value) => {
        expect(commaSeparatedToArray(value as unknown as string[])).toEqual(value);
    });
});

describe("allowlist config fields", () => {
    it.each([
        "httpAllowedHosts",
        "httpAllowedOrigins",
        "monitoringServerAllowedHosts",
        "monitoringServerAllowedOrigins",
    ])("%s rejects non-string values instead of treating them as unset", (field) => {
        for (const value of [null, [null], [5]]) {
            const result = UserConfigSchema.safeParse({ [field]: value });
            expect(result.success).toBe(false);
            expect(result.error?.issues[0]?.path[0]).toBe(field);
        }
    });

    it("leaves allowlists undefined when not set", () => {
        const config = UserConfigSchema.parse({});
        expect(config.httpAllowedHosts).toBeUndefined();
        expect(config.monitoringServerAllowedHosts).toBeUndefined();
    });
});
