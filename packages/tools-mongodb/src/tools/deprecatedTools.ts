/**
 * Tools that no longer exist, mapped to their replacement and the message returned when a client still calls
 * them. They are not registered, so they do not appear in the tool list.
 */
export const DeprecatedMongoDBTools: Readonly<Record<string, { replacement: string; message: string }>> = {
    "rename-collection": {
        replacement: "update-collection",
        message:
            'The rename-collection tool is deprecated and no longer renames collections. Use the update-collection tool with the "newName" argument instead (and "dropTarget" if the target should be replaced).',
    },
};
