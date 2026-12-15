/**
 * Tools that are no longer registered, mapped to the tool that replaced them. A call to one of them is redirected to
 * the replacement, with its arguments converted by `mapArguments`, as long as the replacement is available. The
 * names also migrate in the `disabledTools` and `confirmationRequiredTools` settings.
 */
export interface DeprecatedToolRedirect {
    /** The name of the tool that replaced it. */
    replacement: string;
    /** Converts the arguments of the removed tool to those of the replacement. */
    mapArguments: (args: Record<string, unknown>) => Record<string, unknown>;
}

export const DeprecatedMongoDBTools: Readonly<Record<string, DeprecatedToolRedirect>> = {
    "rename-collection": {
        replacement: "update-collection",
        mapArguments: ({ newName, dropTarget, ...rest }) => ({
            ...rest,
            update: [{ type: "rename", newName, ...(dropTarget !== undefined ? { dropTarget } : {}) }],
        }),
    },
};

/** Replaces the names of removed tools with their replacements, without duplicates. Undefined stays undefined. */
export function migrateDeprecatedToolNames(names: readonly string[]): string[];
export function migrateDeprecatedToolNames(names: readonly string[] | undefined): string[] | undefined;
export function migrateDeprecatedToolNames(names: readonly string[] | undefined): string[] | undefined {
    if (names === undefined) {
        return undefined;
    }
    return [
        ...new Set(
            names.map((name) =>
                Object.hasOwn(DeprecatedMongoDBTools, name) ? (DeprecatedMongoDBTools[name]?.replacement ?? name) : name
            )
        ),
    ];
}
