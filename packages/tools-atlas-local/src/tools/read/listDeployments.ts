import type { CallToolResult, ToolExecutionContext } from "@mongodb-js/mcp-types";
import { AtlasLocalToolBase } from "../../atlasLocalTool.js";
import type { ToolArgs } from "@mongodb-js/mcp-core";
import type { OperationType } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import type { Deployment } from "@mongodb-js/atlas-local";
import type { Client } from "@mongodb-js/atlas-local";
import { z } from "zod";

const ListDeploymentsOutputSchema = {
    count: z.number(),
    deployments: z.array(
        z.object({
            name: z.string().optional(),
            state: z.string(),
            mongodbVersion: z.string(),
        })
    ),
};

const ListDeploymentsArgsShape = {};

export class ListDeploymentsTool extends AtlasLocalToolBase {
    static toolName = "atlas-local-list-deployments";
    public title = "List Atlas Local Deployments";
    public description = "List MongoDB Atlas local deployments";
    static operationType: OperationType = "read";
    public argsShape(): typeof ListDeploymentsArgsShape {
        return ListDeploymentsArgsShape;
    }
    public override outputSchema(): typeof ListDeploymentsOutputSchema {
        return ListDeploymentsOutputSchema;
    }

    protected async executeWithAtlasLocalClient(
        _args: ToolArgs<ReturnType<typeof this.argsShape>>,
        { client }: { client: Client; context: ToolExecutionContext }
    ): Promise<CallToolResult> {
        // List the deployments
        const deployments = await client.listDeployments();

        // Format the deployments
        return this.formatDeploymentsTable(deployments);
    }

    private formatDeploymentsTable(deployments: Deployment[]): CallToolResult {
        // Check if deployments are absent
        if (!deployments?.length) {
            return {
                content: [{ type: "text", text: "No deployments found." }],
                structuredContent: {
                    count: 0,
                    deployments: [],
                },
            };
        }

        // Filter out the fields we want to return to the user
        // We don't want to return the entire deployment object because it contains too much data
        const deploymentsJson = deployments.map((deployment) => {
            return {
                name: deployment.name,
                state: deployment.state,
                mongodbVersion: deployment.mongodbVersion,
            };
        });

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${deployments.length} deployments`,
                JSON.stringify(deploymentsJson)
            ),
            structuredContent: {
                count: deployments.length,
                deployments: deploymentsJson,
            },
        };
    }
}
