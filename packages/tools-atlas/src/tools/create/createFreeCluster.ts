import { z } from "zod";
import { type ToolArgs, type ToolResult } from "@mongodb-js/mcp-core";
import type { OperationType, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasToolBase } from "../../atlasTool.js";
import type { ClusterDescription20240805 } from "@mongodb-js/mcp-atlas-api-client";
import { ensureCurrentIpInAccessList, getAccessListNote } from "../../helpers/accessListUtils.js";
import { AtlasArgs } from "../../args.js";

const CreateFreeClusterOutputSchema = {
    created: z.boolean().describe("Whether the cluster was created successfully"),
};

const CreateFreeClusterArgsShape = {
    projectId: AtlasArgs.projectId().describe("Atlas project ID to create the cluster in"),
    name: AtlasArgs.clusterName().describe("Name of the cluster"),
    region: AtlasArgs.region().describe("Region of the cluster").default("US_EAST_1"),
};

export class CreateFreeClusterTool extends AtlasToolBase {
    static toolName = "atlas-create-free-cluster";
    public title = "Create Free Atlas Cluster";
    public description = "Create a free MongoDB Atlas cluster";
    static operationType: OperationType = "create";
    public argsShape(): typeof CreateFreeClusterArgsShape {
        return CreateFreeClusterArgsShape;
    }
    public override outputSchema(): typeof CreateFreeClusterOutputSchema {
        return CreateFreeClusterOutputSchema;
    }

    protected async execute(
        { projectId, name, region }: ToolArgs<ReturnType<typeof this.argsShape>>,
        { request }: ToolExecutionContext
    ): Promise<ToolResult<ReturnType<typeof this.outputSchema>>> {
        const input = {
            groupId: projectId,
            name,
            clusterType: "REPLICASET",
            replicationSpecs: [
                {
                    zoneName: "Zone 1",
                    regionConfigs: [
                        {
                            providerName: "TENANT",
                            backingProviderName: "AWS",
                            regionName: region,
                            electableSpecs: {
                                instanceSize: "M0",
                            },
                        },
                    ],
                },
            ],
            terminationProtectionEnabled: false,
        } as unknown as ClusterDescription20240805;

        const ipAccessListResult = await ensureCurrentIpInAccessList({
            apiClient: this.server.apiClient,
            projectId,
            context: request,
        });
        await this.server.apiClient.createCluster(
            {
                params: {
                    path: {
                        groupId: projectId,
                    },
                },
                body: input,
            },
            request
        );

        const ipAccessListNote = getAccessListNote(ipAccessListResult);

        return {
            content: [
                { type: "text", text: `Cluster "${name}" has been created in region "${region}".` },
                ...(ipAccessListNote ? [{ type: "text" as const, text: ipAccessListNote }] : []),
            ],
            structuredContent: {
                created: true,
            },
        };
    }
}
