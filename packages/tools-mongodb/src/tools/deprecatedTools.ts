import type { CallToolResult } from "@mongodb-js/mcp-types";

/**
 * How a deprecated tool, which is never registered, maps to the tool that replaced it. A call to it is redirected to
 * the replacement, with its arguments converted by `mapArguments` and the result converted back by `mapResult`, as long
 * as the replacement is available. In the `disabledTools` and `confirmationRequiredTools` settings, the replacement is
 * added next to the deprecated name.
 */
export interface DeprecatedToolRedirect {
    /** The name of the tool that replaced it. */
    replacement: string;
    /** Converts the arguments of the deprecated tool to those of the replacement. */
    mapArguments: (args: Record<string, unknown>) => Record<string, unknown>;
    /** Converts the result of the replacement to that of the deprecated tool. */
    mapResult?: (result: CallToolResult) => CallToolResult;
}
