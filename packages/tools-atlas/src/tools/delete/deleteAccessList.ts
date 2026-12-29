import { z } from "zod";
import { type ToolArgs, type ToolResult, ToolArgumentValidationError } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import { ApiClientError } from "@mongodb-js/mcp-atlas-api-client";
import { AtlasArgs } from "../../args.js";

const MAX_ENTRIES = 50;

export const DeleteAccessListArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID"),
    ipAddresses: z.array(AtlasArgs.ipAddress()).min(1).max(MAX_ENTRIES).describe("IP addresses to remove").optional(),
    cidrBlocks: z.array(AtlasArgs.cidrBlock()).min(1).max(MAX_ENTRIES).describe("CIDR blocks to remove").optional(),
};

const DeleteAccessListOutputSchema = {
    projectId: z.string(),
    results: z.array(
        z.object({
            entry: z.string(),
            deleted: z.boolean(),
            error: z.string().optional(),
        })
    ),
};

type DeleteAccessListArgsType = ToolArgs<typeof DeleteAccessListArgs>;

export class DeleteAccessListTool extends AtlasToolBase {
    static toolName = "atlas-delete-access-list";
    public description =
        "Remove IP addresses or CIDR blocks from a MongoDB Atlas project's IP access list. Only IPv4 entries are supported. Clients connecting from them lose access; existing connections may stay open briefly.";
    static operationType: OperationType = "delete";
    public argsShape(): typeof DeleteAccessListArgs {
        return DeleteAccessListArgs;
    }
    public override outputSchema(): typeof DeleteAccessListOutputSchema {
        return DeleteAccessListOutputSchema;
    }

    private validate({ ipAddresses, cidrBlocks }: DeleteAccessListArgsType): string[] {
        if (!ipAddresses && !cidrBlocks) {
            throw new ToolArgumentValidationError("Provide ipAddresses, cidrBlocks or both.");
        }
        return [...new Set([...(ipAddresses ?? []), ...(cidrBlocks ?? [])])];
    }

    protected async execute(
        args: DeleteAccessListArgsType,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const entries = this.validate(args);
        const { projectId } = args;

        const results: { entry: string; deleted: boolean; error?: string }[] = [];
        for (const [index, entry] of entries.entries()) {
            request.signal.throwIfAborted();
            try {
                // openapi-fetch URL-encodes path params, so the raw value (including "/") is passed.
                await this.server.apiClient.deleteAccessListEntry(
                    { params: { path: { groupId: projectId, entryValue: entry } }, signal: request.signal },
                    request
                );
                results.push({ entry, deleted: true });
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }
                const isAuthError = error instanceof ApiClientError && [401, 402, 403].includes(error.response.status);
                // Auth errors apply to the whole project: surface them with the base class hints
                // when nothing was deleted, otherwise stop and report what happened.
                if (isAuthError && !results.some((r) => r.deleted)) {
                    throw error;
                }
                results.push({
                    entry,
                    deleted: false,
                    error: this.server.keychain.redact(error instanceof Error ? error.message : String(error)),
                });
                if (isAuthError) {
                    for (const remaining of entries.slice(index + 1)) {
                        results.push({
                            entry: remaining,
                            deleted: false,
                            error: "Not attempted after an authorization error",
                        });
                    }
                    break;
                }
            }
        }

        const deletedCount = results.filter((r) => r.deleted).length;
        const failures = results.filter((r) => !r.deleted);
        const text = [
            `Removed ${deletedCount} of ${results.length} entries from the access list of project ${projectId}.`,
            ...(failures.length ? ["These entries were not removed:"] : []),
            ...failures.map((r) => `- ${r.entry}: ${r.error}`),
        ].join("\n");

        return {
            content: [{ type: "text", text }],
            structuredContent: { projectId, results },
            ...(deletedCount === 0 && { isError: true }),
        };
    }

    protected getConfirmationMessage(args: DeleteAccessListArgsType): string {
        const entries = this.validate(args);
        return (
            `You are about to remove the following entries from the access list of Atlas project \`${args.projectId}\`:\n\n` +
            entries.map((entry) => `- \`${entry}\``).join("\n") +
            "\n\nClients connecting from these addresses will lose access; existing connections may stay open briefly. " +
            "**Do you confirm the execution of the action?**"
        );
    }
}
