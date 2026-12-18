import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import type { ToolArgs, ToolResult } from "@mongodb-js/mcp-core";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { z } from "zod";
import type {
    PaginatedClusterDescription20240805,
    PaginatedOrgGroupView,
    Group,
    PaginatedFlexClusters20241113,
} from "@mongodb-js/mcp-atlas-api-client";
import { formatCluster, formatFlexCluster } from "../../helpers/cluster.js";
import { AtlasArgs } from "../../args.js";

export const ListClustersArgs = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to filter clusters").optional(),
};

const ClusterOutputSchema = {
    name: z.string().optional(),
    clusterId: z.string().optional(),
    instanceType: z.enum(["FREE", "DEDICATED", "FLEX"]),
    instanceSize: z.string().optional(),
    provider: z.string().optional(),
    region: z.string().optional(),
    paused: z.boolean(),
    state: z.enum(["IDLE", "CREATING", "UPDATING", "DELETING", "REPAIRING"]).optional(),
    mongoDBVersion: z.string().optional(),
    connectionStrings: z.record(z.string(), z.unknown()).optional(),
    processIds: z.array(z.string()).optional(),
};

const ClusterSummaryOutputSchema = z.object({
    clusterName: z.string().optional(),
    projectId: z.string().optional(),
    projectName: z.string().optional(),
});

const ListClusterItemOutputSchema = z.union([ClusterSummaryOutputSchema, z.object(ClusterOutputSchema)]);

const ListClustersOutputSchema = {
    projectId: z.string().optional(),
    projectName: z.string().optional(),
    clusters: z.array(ListClusterItemOutputSchema),
    totalCount: z.number(),
};

export class ListClustersTool extends AtlasToolBase {
    static toolName = "atlas-list-clusters";
    public title = "List Atlas Clusters";
    public description = "List MongoDB Atlas clusters";
    static operationType: OperationType = "read";
    public argsShape(): typeof ListClustersArgs {
        return ListClustersArgs;
    }
    public override outputSchema(): typeof ListClustersOutputSchema {
        return ListClustersOutputSchema;
    }

    protected async execute(
        { projectId }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        if (!projectId) {
            const data = await this.server.apiClient.listClusterDetails(undefined, request);

            return this.formatAllClustersTable(data);
        } else {
            const project = await this.server.apiClient.getGroup(
                {
                    params: {
                        path: {
                            groupId: projectId,
                        },
                    },
                },
                request
            );

            if (!project?.id) {
                throw new Error(`Project with ID "${projectId}" not found.`);
            }

            const [clustersResult, flexClustersResult] = await Promise.allSettled([
                this.server.apiClient.listClusters(
                    {
                        params: {
                            path: {
                                groupId: project.id || "",
                            },
                        },
                    },
                    request
                ),
                this.server.apiClient.listFlexClusters(
                    {
                        params: {
                            path: {
                                groupId: project.id || "",
                            },
                        },
                    },
                    request
                ),
            ]);

            const clusters = clustersResult.status === "fulfilled" ? clustersResult.value : undefined;
            const flexClusters = flexClustersResult.status === "fulfilled" ? flexClustersResult.value : undefined;

            return this.formatClustersTable({ project, clusters, flexClusters });
        }
    }

    private formatAllClustersTable(clusters?: PaginatedOrgGroupView): ToolResult<typeof ListClustersOutputSchema> {
        if (!clusters?.results?.length) {
            return {
                content: [{ type: "text", text: "No clusters found." }],
                structuredContent: {
                    clusters: [],
                    totalCount: 0,
                },
            };
        }
        const formattedClusters = clusters.results
            .map((result) => {
                return (result.clusters || []).map((cluster) => ({
                    projectName: result.groupName,
                    projectId: result.groupId,
                    clusterName: cluster.name,
                }));
            })
            .flat();
        if (!formattedClusters.length) {
            return {
                content: [{ type: "text", text: "No clusters found." }],
                structuredContent: {
                    clusters: [],
                    totalCount: 0,
                },
            };
        }

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${formattedClusters.length} clusters across all projects`,
                JSON.stringify(formattedClusters)
            ),
            structuredContent: {
                clusters: formattedClusters,
                totalCount: formattedClusters.length,
            },
        };
    }

    private formatClustersTable({
        project,
        clusters,
        flexClusters,
    }: {
        project: Group;
        clusters: PaginatedClusterDescription20240805 | undefined;
        flexClusters: PaginatedFlexClusters20241113 | undefined;
    }): ToolResult<typeof ListClustersOutputSchema> {
        // Check if both traditional clusters and flex clusters are absent
        if (!clusters?.results?.length && !flexClusters?.results?.length) {
            return {
                content: [{ type: "text", text: "No clusters found." }],
                structuredContent: {
                    projectId: project.id,
                    projectName: project.name,
                    clusters: [],
                    totalCount: 0,
                },
            };
        }
        const formattedClusters = clusters?.results?.map((cluster) => formatCluster(cluster)) || [];
        const formattedFlexClusters = flexClusters?.results?.map((cluster) => formatFlexCluster(cluster)) || [];
        const allClusters = [...formattedClusters, ...formattedFlexClusters];

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${allClusters.length} clusters in project ${project.id}:`,
                JSON.stringify({ projectName: project.name, clusters: allClusters })
            ),
            structuredContent: {
                projectId: project.id,
                projectName: project.name,
                clusters: allClusters,
                totalCount: allClusters.length,
            },
        };
    }
}
