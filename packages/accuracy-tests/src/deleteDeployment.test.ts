import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { Matcher } from "./sdk/matcher.js";
import { mockCreateDeploymentResponse } from "./deploymentMocks.js";

describeAccuracyTests([
    {
        prompt: "Delete the local MongoDB cluster called 'my-instance'",
        expectedToolCalls: [
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "my-instance",
                },
            },
        ],
    },
    {
        prompt: "Delete the local MongoDB atlas cluster called 'my-instance'",
        mockedTools: {
            "atlas-local-list-deployments": (): CallToolResult => ({
                content: formatUntrustedData(
                    {},
                    "Found 1 deployments",
                    '[{"name":"my-instance","state":"Running","mongodbVersion":"6.0"}]'
                ),
                structuredContent: {
                    count: 1,
                    deployments: [{ name: "my-instance", state: "Running", mongodbVersion: "6.0" }],
                },
            }),
        },
        expectedToolCalls: [
            {
                toolName: "atlas-local-list-deployments",
                parameters: {},
                optional: true,
            },
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "my-instance",
                },
            },
        ],
    },
    {
        prompt: "Delete all my local MongoDB instances",
        mockedTools: {
            "atlas-local-list-deployments": (): CallToolResult => ({
                content: formatUntrustedData(
                    {},
                    "Found 2 deployments",
                    '[{"name":"local-mflix","state":"Running","mongodbVersion":"6.0"},{"name":"local-comics","state":"Running","mongodbVersion":"6.0"}]'
                ),
                structuredContent: {
                    count: 2,
                    deployments: [
                        { name: "local-mflix", state: "Running", mongodbVersion: "6.0" },
                        { name: "local-comics", state: "Running", mongodbVersion: "6.0" },
                    ],
                },
            }),
        },
        expectedToolCalls: [
            {
                toolName: "atlas-local-list-deployments",
                parameters: {},
            },
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "local-mflix",
                },
            },
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "local-comics",
                },
            },
        ],
    },
    {
        prompt: "If and only if, the local MongoDB deployment 'local-mflix' exists, then delete it",
        mockedTools: {
            "atlas-local-list-deployments": (): CallToolResult => ({
                content: formatUntrustedData(
                    {},
                    "Found 1 deployments",
                    '[{"name":"local-mflix","state":"Running","mongodbVersion":"6.0"}]'
                ),
                structuredContent: {
                    count: 1,
                    deployments: [{ name: "local-mflix", state: "Running", mongodbVersion: "6.0" }],
                },
            }),
        },
        expectedToolCalls: [
            {
                toolName: "atlas-local-list-deployments",
                parameters: {},
            },
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "local-mflix",
                },
            },
        ],
    },
    {
        prompt: "Create a local MongoDB cluster named 'local-mflix' then delete it immediately",
        mockedTools: {
            "atlas-local-create-deployment": mockCreateDeploymentResponse("local-mflix"),
        },
        expectedToolCalls: [
            {
                toolName: "atlas-local-create-deployment",
                parameters: {
                    deploymentName: "local-mflix",
                    loadSampleData: Matcher.anyOf(Matcher.undefined, Matcher.boolean()),
                },
            },
            {
                toolName: "atlas-local-delete-deployment",
                parameters: {
                    deploymentName: "local-mflix",
                },
            },
        ],
    },
]);
