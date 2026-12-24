import { describe, expect, it } from "vitest";
import { Long } from "bson";
import { DeleteManyTool } from "./deleteMany.js";

// getConfirmationMessage only formats its arguments, so we can call it without constructing
// the full tool (which needs a session and connection manager).
const confirmationMessage = (filter: Record<string, unknown> | undefined): string => {
    const tool = Object.create(DeleteManyTool.prototype) as unknown as {
        getConfirmationMessage: (args: Record<string, unknown>) => string;
    };
    return tool.getConfirmationMessage({ database: "db", collection: "coll", filter });
};

// The message is markdown-escaped, so strip the backslashes before looking for values.
const unescaped = (message: string): string => message.replace(/\\/g, "");

describe("DeleteManyTool confirmation message", () => {
    it("shows an int64 filter value exactly", () => {
        // 2^53 + 1 cannot be held by a JavaScript number; relaxed EJSON would print ...992.
        const message = unescaped(confirmationMessage({ accountId: Long.fromString("9007199254740993") }));

        expect(message).toContain('"accountId":{"$numberLong":"9007199254740993"}');
        expect(message).not.toContain("9007199254740992");
    });

    it("shows ordinary numbers and strings as plain JSON", () => {
        const message = unescaped(confirmationMessage({ age: 30, name: "Ada" }));

        expect(message).toContain('{ "filter": {"age":30,"name":"Ada"} }');
    });

    it("says all documents will be deleted when there is no filter", () => {
        expect(confirmationMessage(undefined)).toContain("**All documents** (No filter)");
        expect(confirmationMessage({})).toContain("**All documents** (No filter)");
    });
});
