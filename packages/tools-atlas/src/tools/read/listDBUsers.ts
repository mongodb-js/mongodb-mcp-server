import { z } from "zod";
import { AtlasToolBase } from "../../atlasTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { AtlasArgs } from "../../args.js";
import { fetchAllPages } from "../../helpers/pagination.js";

export const ListDBUsersArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to filter DB users"),
};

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
        { projectId }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const results = await fetchAllPages((query) =>
            this.server.apiClient.listDatabaseUsers({ params: { path: { groupId: projectId }, query } }, request)
        );

        if (!results.length) {
            return {
                content: [{ type: "text", text: " No database users found" }],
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
