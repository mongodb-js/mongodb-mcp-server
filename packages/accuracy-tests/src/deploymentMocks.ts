import type { CallToolResult } from "@mongodb-js/mcp-types";

export function mockCreateDeploymentResponse(name: string): () => CallToolResult {
    return () => ({
        content: [
            {
                type: "text",
                text: `Deployment with container ID "1FOO" and name "${name}" created.`,
            },
        ],
        structuredContent: {
            deploymentName: name,
            containerId: "1FOO",
            loadSampleData: false,
            imageTag: "latest",
        },
    });
}
