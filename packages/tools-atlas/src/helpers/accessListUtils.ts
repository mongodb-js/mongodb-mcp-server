import { LogId, requestIdAttr } from "@mongodb-js/mcp-core";
import type { ApiClient, ApiClientRequestContext } from "@mongodb-js/mcp-atlas-api-client";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";

export const DEFAULT_ACCESS_LIST_COMMENT = "Added by MongoDB MCP Server to enable tool access";

/**
 * Note appended to tool results when the current public IP was added to the
 * project's IP access list as part of the tool's execution.
 */
export const ACCESS_LIST_ADDED_NOTE =
    "Note: Your current IP address has been added to the Atlas project's IP access list to enable secure connection.";

/**
 * Note appended to tool results when automatic IP access list setup was skipped
 * because the deployment cannot determine the caller's public IP address.
 */
export const ACCESS_LIST_SKIPPED_NOTE =
    "No IP access list changes were made because this server cannot determine your public IP address. " +
    "To connect from your own machine, add its public IP address to the project's IP access list — " +
    "for example with the atlas-create-access-list tool or through the Atlas UI.";

/**
 * Note appended to tool results when the attempt to add the current public IP
 * to the project's IP access list failed (IP lookup or entry creation error).
 */
export const ACCESS_LIST_FAILED_NOTE =
    "No IP access list changes were made because the attempt to add your current IP address " +
    "to the project's IP access list did not succeed. To connect from your own machine, " +
    "retry with the atlas-create-access-list tool or add your IP through the Atlas UI.";

/**
 * Maps an {@link EnsureCurrentIpResult} to the note a tool should append to its
 * result, or `undefined` when there is nothing worth reporting (the current IP
 * can already connect).
 */
export function getAccessListNote(result: EnsureCurrentIpResult): string | undefined {
    switch (result) {
        case "added":
            return ACCESS_LIST_ADDED_NOTE;
        case "already-present":
            return undefined;
        case "skipped":
            return ACCESS_LIST_SKIPPED_NOTE;
        case "failed":
            return ACCESS_LIST_FAILED_NOTE;
    }
}

export async function makeCurrentIpAccessListEntry({
    apiClient,
    projectId,
    comment = DEFAULT_ACCESS_LIST_COMMENT,
}: {
    apiClient: ApiClient;
    projectId: string;
    comment?: string;
}): Promise<{ groupId: string; ipAddress: string; comment: string }> {
    const { currentIpv4Address } = await apiClient.getIpInfo();
    return {
        groupId: projectId,
        ipAddress: currentIpv4Address,
        comment,
    };
}

/**
 * Outcome of {@link ensureCurrentIpInAccessList}:
 * - `added` - a new access list entry was created for the current IP
 * - `already-present` - the current IP was already in the access list (a
 *   temporary entry may have had its expiry pushed out)
 * - `skipped` - the deployment does not support current IP detection
 * - `failed` - the IP could not be determined or the entry could not be created
 */
export type EnsureCurrentIpResult = "added" | "already-present" | "skipped" | "failed";

type AccessListEntry = Awaited<ReturnType<ApiClient["getAccessListEntry"]>>;

async function findAccessListEntry({
    apiClient,
    projectId,
    ipAddress,
    context,
}: {
    apiClient: ApiClient;
    projectId: string;
    ipAddress: string;
    context?: ApiClientRequestContext;
}): Promise<AccessListEntry | undefined> {
    try {
        return await apiClient.getAccessListEntry(
            { params: { path: { groupId: projectId, entryValue: ipAddress } } },
            context
        );
    } catch (err) {
        if (err instanceof ApiClientError && err.response?.status === 404) {
            return undefined;
        }
        throw err;
    }
}

/**
 * An existing entry is extended only when it is temporary and expires before
 * the requested date. Permanent entries are never touched (Atlas rejects
 * making them temporary), and a later expiry is never shortened.
 */
function needsExtension(existing: AccessListEntry, deleteAfterDate: Date | undefined): boolean {
    if (!deleteAfterDate || !existing.deleteAfterDate) {
        return false;
    }

    return Date.parse(existing.deleteAfterDate) < deleteAfterDate.getTime();
}

/**
 * Ensures the current public IP is in the access list for the given Atlas project.
 * Never throws - failures are reported through the returned {@link EnsureCurrentIpResult}.
 * @param apiClient The Atlas API client instance
 * @param projectId The Atlas project ID
 * @param deleteAfterDate When set, a new entry is temporary and Atlas deletes it
 * after this date (at most one week in the future). An existing temporary entry
 * that would expire sooner is extended to this date; an existing permanent entry,
 * or one that already outlives this date, is left untouched.
 */
export async function ensureCurrentIpInAccessList({
    apiClient,
    projectId,
    context,
    deleteAfterDate,
}: {
    apiClient: ApiClient;
    projectId: string;
    context?: ApiClientRequestContext;
    deleteAfterDate?: Date;
}): Promise<EnsureCurrentIpResult> {
    if (!apiClient.supportsCurrentIpLookup) {
        apiClient.logger.debug({
            id: LogId.atlasIpAccessListAddFailure,
            context: "accessListUtils",
            message: `Skipping IP access list setup for project ${projectId}: this deployment does not support current IP detection.`,
            attributes: { ...requestIdAttr(context?.headers) },
        });

        return "skipped";
    }

    try {
        const { currentIpv4Address: ipAddress } = await apiClient.getIpInfo();
        const existing = await findAccessListEntry({ apiClient, projectId, ipAddress, context });

        if (existing && !needsExtension(existing, deleteAfterDate)) {
            apiClient.logger.debug({
                id: LogId.atlasIpAccessListAdded,
                context: "accessListUtils",
                message: `IP address ${ipAddress} is already present in the access list for project ${projectId}.`,
                attributes: { ...requestIdAttr(context?.headers) },
            });
            return "already-present";
        }

        // Atlas replaces an existing entry for the same IP in place, so this
        // both creates a missing entry and extends an expiring one without the
        // IP ever leaving the list. An existing comment is preserved.
        const entry = {
            groupId: projectId,
            ipAddress,
            comment: existing?.comment ?? DEFAULT_ACCESS_LIST_COMMENT,
            ...(deleteAfterDate && { deleteAfterDate: deleteAfterDate.toISOString() }),
        };
        await apiClient.createAccessListEntry(
            {
                params: { path: { groupId: projectId } },
                body: [entry],
            },
            context
        );
        apiClient.logger.debug({
            id: LogId.atlasIpAccessListAdded,
            context: "accessListUtils",
            message: existing
                ? `IP access list entry extended: ${JSON.stringify(entry)}`
                : `IP access list created: ${JSON.stringify(entry)}`,
            attributes: { ...requestIdAttr(context?.headers) },
        });
        return existing ? "already-present" : "added";
    } catch (err) {
        apiClient.logger.warning({
            id: LogId.atlasIpAccessListAddFailure,
            context: "accessListUtils",
            message: `Error adding IP access list: ${err instanceof Error ? err.message : String(err)}`,
            attributes: { ...requestIdAttr(context?.headers) },
        });
    }

    return "failed";
}
