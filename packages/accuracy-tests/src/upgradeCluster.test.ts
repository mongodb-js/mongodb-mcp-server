import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { Matcher } from "./sdk/matcher.js";

function mockUpgradeResponse(clusterName: string, fromTier: string, toTier: string): () => CallToolResult {
    return () => ({
        content: [
            {
                type: "text",
                text: `Cluster "${clusterName}" is being upgraded from ${fromTier} to ${toTier} tier. This may take a few minutes.`,
            },
        ],
    });
}

function mockScaleResponse(clusterName: string, targetInstanceSize: string): () => CallToolResult {
    return () => ({
        content: [
            {
                type: "text",
                text: `Cluster "${clusterName}" is being scaled to ${targetInstanceSize}. This may take a few minutes.`,
            },
        ],
    });
}

function mockInspectClusterResponse({
    instanceType,
    instanceSize,
}: {
    instanceType: "FREE" | "FLEX" | "DEDICATED";
    instanceSize: string;
}): CallToolResult {
    return {
        content: [
            {
                type: "text",
                text: JSON.stringify({
                    name: CLUSTER_NAME,
                    instanceType,
                    instanceSize,
                    provider: "AWS",
                    region: "US_EAST_1",
                    paused: false,
                    state: "IDLE",
                }),
            },
        ],
    };
}

const PROJECT_ID = "9123a4b056c7d890e1f2a3f4";
const CLUSTER_NAME = "MyCluster";

/** Restating the cluster's current provider/region (as returned by the mocks) is a no-op override. */
const optionalCurrentProvider = Matcher.anyOf(Matcher.undefined, Matcher.value("AWS"));
const optionalCurrentRegion = Matcher.anyOf(Matcher.undefined, Matcher.value("US_EAST_1"));

const mockListProjects = {
    "atlas-list-projects": (): CallToolResult => ({
        content: [{ type: "text", text: JSON.stringify([{ name: "MyProject", id: PROJECT_ID }]) }],
    }),
};

const mockInspectFreeCluster = {
    "atlas-inspect-cluster": (): CallToolResult =>
        mockInspectClusterResponse({ instanceType: "FREE", instanceSize: "M0" }),
};

const mockInspectFlexCluster = {
    "atlas-inspect-cluster": (): CallToolResult =>
        mockInspectClusterResponse({ instanceType: "FLEX", instanceSize: "FLEX" }),
};

const mockInspectDedicatedCluster = {
    "atlas-inspect-cluster": (): CallToolResult =>
        mockInspectClusterResponse({ instanceType: "DEDICATED", instanceSize: "M10" }),
};

const optionalListProjects = [{ toolName: "atlas-list-projects", parameters: {}, optional: true as const }];

const optionalInspectCluster = [
    {
        toolName: "atlas-inspect-cluster",
        parameters: { projectId: PROJECT_ID, clusterName: CLUSTER_NAME },
        optional: true as const,
    },
];

describeAccuracyTests([
    {
        prompt: `Upgrade the free cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to Flex tier`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "Flex"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: Matcher.anyOf(Matcher.value("FLEX"), Matcher.undefined),
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Upgrade the cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to M10 Dedicated`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "M10 Dedicated"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: "M10",
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Upgrade my free cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" directly to M10 Dedicated, skipping Flex`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "M10 Dedicated"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: "M10",
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Upgrade the Flex cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to Dedicated`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFlexCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Flex", "M10 Dedicated"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: Matcher.anyOf(Matcher.value("M10"), Matcher.undefined),
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Upgrade cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to M10 using AWS in the US_EAST_1 region`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "M10 Dedicated"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: "M10",
                    provider: "AWS",
                    region: "US_EAST_1",
                },
            },
        ],
    },
    {
        prompt: `List the clusters in project "${PROJECT_ID}", then upgrade "${CLUSTER_NAME}" to Flex tier`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-list-clusters": (): CallToolResult => ({
                content: [
                    {
                        type: "text",
                        text: `Found 1 cluster in project ${PROJECT_ID}:\n\nName | Tier | Provider | Region\n-----|------|----------|-------\n${CLUSTER_NAME} | M0 (Free) | AWS | US_EAST_1`,
                    },
                ],
            }),
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "Flex"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-list-clusters",
                parameters: {
                    projectId: PROJECT_ID,
                },
            },
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: Matcher.anyOf(Matcher.value("FLEX"), Matcher.undefined),
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Scale cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to M20`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectDedicatedCluster,
            "atlas-upgrade-cluster": mockScaleResponse(CLUSTER_NAME, "M20"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: "M20",
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Enable autoscaling on cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" between M10 and M30`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectDedicatedCluster,
            "atlas-upgrade-cluster": mockScaleResponse(CLUSTER_NAME, "M10"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    computeAutoScaling: true,
                    minInstanceSize: "M10",
                    maxInstanceSize: "M30",
                    targetTier: Matcher.undefined,
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Disable autoscaling on cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}"`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectDedicatedCluster,
            "atlas-upgrade-cluster": mockScaleResponse(CLUSTER_NAME, "M10"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    computeAutoScaling: false,
                    targetTier: Matcher.undefined,
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Increase the max autoscaling size on cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to M40`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectDedicatedCluster,
            "atlas-upgrade-cluster": mockScaleResponse(CLUSTER_NAME, "M10"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    maxInstanceSize: "M40",
                    targetTier: Matcher.undefined,
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
    {
        prompt: `Upgrade my free cluster "${CLUSTER_NAME}" in project "${PROJECT_ID}" to M10 Dedicated with autoscaling disabled`,
        mockedTools: {
            ...mockListProjects,
            ...mockInspectFreeCluster,
            "atlas-upgrade-cluster": mockUpgradeResponse(CLUSTER_NAME, "Free", "M10 Dedicated"),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            ...optionalInspectCluster,
            {
                toolName: "atlas-upgrade-cluster",
                parameters: {
                    projectId: PROJECT_ID,
                    clusterName: CLUSTER_NAME,
                    targetTier: "M10",
                    computeAutoScaling: false,
                    provider: optionalCurrentProvider,
                    region: optionalCurrentRegion,
                },
            },
        ],
    },
]);
