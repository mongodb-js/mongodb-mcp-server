import { RenameCollectionTool } from "./update/renameCollection.js";

/**
 * Tools that are no longer registered, mapped to the tool that replaced them. A call to one of them is redirected to
 * the replacement, with its arguments converted by `mapArguments`, as long as the replacement is available. In the
 * `disabledTools` and `confirmationRequiredTools` settings, the replacement is added next to the deprecated name.
 */
export interface DeprecatedToolRedirect {
    /** The name of the tool that replaced it. */
    replacement: string;
    /** Converts the arguments of the removed tool to those of the replacement. */
    mapArguments: (args: Record<string, unknown>) => Record<string, unknown>;
}

// The tools that are no longer registered. Each one says, in `deprecatedReplacement`, what replaced it.
const deprecatedToolClasses = [RenameCollectionTool];

// No prototype, so that a name like "constructor" or "toString" is never found. The type does not know that
// `__proto__: null` removes the prototype rather than adding a property.
export const DeprecatedMongoDBTools = {
    __proto__: null,
    ...Object.fromEntries(deprecatedToolClasses.map((tool) => [tool.toolName, tool.deprecatedReplacement])),
} as unknown as Readonly<Record<string, DeprecatedToolRedirect>>;

/**
 * Adds the replacement of each removed tool right after its name, without duplicates. The removed name is kept,
 * because its class is still exported and can be registered explicitly by an embedder, and then the setting must
 * apply to it as well.
 */
export function migrateDeprecatedToolNames(names: readonly string[]): string[] {
    return [
        ...new Set(
            names.flatMap((name) => {
                const redirect = DeprecatedMongoDBTools[name];
                return redirect ? [name, redirect.replacement] : [name];
            })
        ),
    ];
}
