import { formatUntrustedData } from "@mongodb-js/mcp-core";
import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import { Matcher } from "./sdk/matcher.js";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { createStreamsDiscoverMock, populatedStreamsFixture, withProcessorStates } from "./streamsMocks.js";

/** Optional verbosity knob on atlas-streams-discover; only prompts asking for full details require "detailed". */
const optionalResponseFormat = Matcher.anyOf(Matcher.undefined, Matcher.value("concise"), Matcher.value("detailed"));

const projectId = "68f600519f16226591d054c0";
const workspaceName = "myworkspace";
const processorName = "myprocessor";

// The processor the diagnose prompts ask about is in a FAILED state with DLQ traffic.
const discoverFixture = {
    ...populatedStreamsFixture,
    processors: withProcessorStates(populatedStreamsFixture.processors, { [processorName]: "FAILED" }),
};

const mockedTools = {
    "atlas-list-projects": (): CallToolResult => {
        return {
            content: formatUntrustedData(
                {},
                "Found 1 projects",
                JSON.stringify([
                    {
                        name: "StreamsProject",
                        id: projectId,
                        orgId: "68f600589f16226591d054c1",
                        created: "N/A",
                    },
                ])
            ),
        };
    },
    "atlas-streams-discover": createStreamsDiscoverMock(discoverFixture),
};

const optionalProjectDiscovery = [{ toolName: "atlas-list-projects", parameters: {}, optional: true }];

const optionalWorkspaceDiscovery = [
    ...optionalProjectDiscovery,
    {
        toolName: "atlas-streams-discover",
        parameters: { projectId, action: "list-workspaces", responseFormat: optionalResponseFormat },
        optional: true,
    },
];

// Simulate prior conversation context where the project was already established
const projectContext = `The user is working in Atlas project 'StreamsProject' (projectId: '${projectId}').`;

describeAccuracyTests(
    [
        {
            prompt: "List all stream processing workspaces in project 'StreamsProject'",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-workspaces",
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Show me details about stream processing workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "inspect-workspace",
                        workspaceName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `What connections are available in workspace '${workspaceName}'?`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-connections",
                        workspaceName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Show me the processors in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-processors",
                        workspaceName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Why is my processor '${processorName}' in workspace '${workspaceName}' failing?`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "diagnose-processor",
                        workspaceName,
                        resourceName: processorName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Show me the networking configuration for my streams project 'StreamsProject'",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "get-networking",
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Show me the details of connection 'events' in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "inspect-connection",
                        workspaceName,
                        resourceName: "events",
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Show me the full configuration of processor '${processorName}' in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "inspect-processor",
                        workspaceName,
                        resourceName: processorName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        // Project discovery test: no project context given, LLM may call atlas-list-projects
        // or ask the user for the project ID — both are valid. Turn 2 supplies the ID so
        // the LLM can call atlas-streams-discover regardless of which path it took.
        {
            prompt: ["What stream processing workspaces do I have?", `The project ID is '${projectId}'`],
            expectedToolCalls: [
                { toolName: "atlas-list-projects", parameters: {}, optional: true },
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-workspaces",
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: [
                `Why is my processor '${processorName}' failing in workspace '${workspaceName}'?`,
                "Can you check the processor health again?",
            ],
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "diagnose-processor",
                        workspaceName,
                        resourceName: processorName,
                        responseFormat: optionalResponseFormat,
                    },
                },
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "diagnose-processor",
                        workspaceName,
                        resourceName: processorName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Give me the full detailed configuration of all processors in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-processors",
                        workspaceName,
                        responseFormat: "detailed",
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: `Give me the full configuration details of all connections in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-connections",
                        workspaceName,
                        responseFormat: "detailed",
                    },
                },
            ],
            mockedTools,
        },
        {
            prompt: "Show me the AWS networking details for us-east-1 in my streams project",
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalProjectDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "get-networking",
                        cloudProvider: "AWS",
                        region: "us-east-1",
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        // PrivateLink-specific: LLM might try list-connections or build/teardown instead of get-networking
        {
            prompt: `Show me the PrivateLink connections for workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "get-networking",
                        workspaceName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        // Ambiguous: "what's the current pipeline" could suggest manage (modify), but should use discover (inspect)
        {
            prompt: `What's the current pipeline for processor '${processorName}' in workspace '${workspaceName}'?`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "inspect-processor",
                        workspaceName,
                        resourceName: processorName,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
        // Pagination: user asks for next page of processors
        {
            prompt: `Show me the next page of processors in workspace '${workspaceName}'`,
            systemPrompt: projectContext,
            expectedToolCalls: [
                ...optionalWorkspaceDiscovery,
                {
                    toolName: "atlas-streams-discover",
                    parameters: {
                        projectId,
                        action: "list-processors",
                        workspaceName,
                        pageNum: 2,
                        responseFormat: optionalResponseFormat,
                    },
                },
            ],
            mockedTools,
        },
    ],
    {}
);
