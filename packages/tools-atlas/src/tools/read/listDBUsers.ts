import { z } from "zod";
import { AtlasToolBase } from "../../atlasTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasArgs } from "../../args.js";
import { fetchAllPages } from "../../helpers/pagination.js";

export const ListDBUsersArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to filter DB users"),
    username: z
        .string()
        .min(1)
        .optional()
        .describe(
            "Return only users whose username matches this glob. * matches any characters; everything else is literal and case-sensitive, so a name without * is an exact match. Examples: test_*, *-ci, alice"
        ),
};

/**
 * Matches `text` against a glob where `*` matches any run of characters and everything else is literal.
 * Uses the two-pointer wildcard algorithm rather than a regex, so the cost stays O(glob × text) for any input.
 */
function matchesGlob(glob: string, text: string): boolean {
    let g = 0;
    let t = 0;
    let starAt = -1;
    let resumeAt = 0;
    while (t < text.length) {
        if (g < glob.length && glob[g] === "*") {
            starAt = g++;
            resumeAt = t;
        } else if (g < glob.length && glob[g] === text[t]) {
            g++;
            t++;
        } else if (starAt !== -1) {
            g = starAt + 1;
            t = ++resumeAt;
        } else {
            return false;
        }
    }
    while (g < glob.length && glob[g] === "*") {
        g++;
    }
    return g === glob.length;
}

const ListDBUsersOutputSchema = {
    projectId: z.string(),
    users: z.array(
        z.object({
            username: z.string(),
            authDatabase: z.string(),
            roles: z.array(
                z.object({
                    roleName: z.string(),
                    databaseName: z.string(),
                    collectionName: z.string().optional(),
                })
            ),
            scopes: z.array(
                z.object({
                    type: z.enum(["CLUSTER", "DATA_LAKE", "STREAM"]),
                    name: z.string(),
                })
            ),
            deleteAfterDate: z.string().optional(),
        })
    ),
    totalCount: z.number(),
};

export class ListDBUsersTool extends AtlasToolBase {
    static toolName = "atlas-list-db-users";
    public title = "List Atlas Database Users";
    public description = "List MongoDB Atlas database users";
    public static operationType: OperationType = "read";
    public argsShape(): typeof ListDBUsersArgs {
        return ListDBUsersArgs;
    }
    public override outputSchema(): typeof ListDBUsersOutputSchema {
        return ListDBUsersOutputSchema;
    }

    protected async execute(
        { projectId, username }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const allUsers = await fetchAllPages((query) =>
            this.server.apiClient.listDatabaseUsers(
                { params: { path: { groupId: projectId }, query }, signal: request.signal },
                request
            )
        );
        const results = username ? allUsers.filter((user) => matchesGlob(username, user.username)) : allUsers;

        if (!results.length) {
            return {
                content: [
                    {
                        type: "text",
                        text: username
                            ? `No database users matching "${username}" found in project ${projectId}`
                            : "No database users found",
                    },
                ],
                structuredContent: {
                    projectId,
                    users: [],
                    totalCount: 0,
                },
            };
        }

        const users = results.map((user) => ({
            username: user.username,
            authDatabase: user.databaseName,
            roles: (user.roles ?? []).map((role) => ({
                roleName: role.roleName,
                databaseName: role.databaseName,
                ...(role.collectionName !== undefined && { collectionName: role.collectionName }),
            })),
            scopes: (user.scopes ?? []).map((scope) => ({
                type: scope.type,
                name: scope.name,
            })),
            ...(user.deleteAfterDate !== undefined && { deleteAfterDate: user.deleteAfterDate }),
        }));

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${users.length} database users in project ${projectId}`,
                JSON.stringify(users)
            ),
            structuredContent: {
                projectId,
                users,
                totalCount: users.length,
            },
        };
    }
}
