import type { CallToolResult } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import type { OperationType, ToolCategory } from "@mongodb-js/mcp-types";
import { LogId } from "@mongodb-js/mcp-core";
import { AssistantToolBase } from "../../assistantTool.js";
import { stringify as yamlStringify } from "yaml";

type KnowledgeSource = {
    /** The name of the data source */
    id: string;
    /** The type of the data source */
    type: string;
    /** A list of available versions for this data source */
    versions: {
        /** The version label of the data source */
        label: string;
        /** Whether this version is the current/default version */
        isCurrent: boolean;
    }[];
};

type ListKnowledgeSourcesResponse = {
    dataSources: KnowledgeSource[];
};

export const ListKnowledgeSourcesToolName = "list-knowledge-sources";

const ListKnowledgeSourcesArgsShape = {};

export class ListKnowledgeSourcesTool extends AssistantToolBase {
    static toolName = ListKnowledgeSourcesToolName;
    static category: ToolCategory = "assistant";
    static operationType: OperationType = "read";
    public title = "List Knowledge Base Sources";
    public description = `List available data sources in the MongoDB Assistant knowledge base. Use this to explore available data sources or to find search filter parameters to use in search-knowledge.`;
    public argsShape(): typeof ListKnowledgeSourcesArgsShape {
        return ListKnowledgeSourcesArgsShape;
    }

    protected async execute(): Promise<CallToolResult> {
        const response = await this.callAssistantApi({
            method: "GET",
            endpoint: "content/sources",
        });
        if (!response.ok) {
            const message = `Failed to list knowledge sources: ${response.statusText}`;
            this.server.logger.debug({
                id: LogId.assistantListKnowledgeSourcesError,
                context: "assistant-list-knowledge-sources",
                message,
            });
            return {
                content: [
                    {
                        type: "text",
                        text: message,
                    },
                ],
                isError: true,
            };
        }
        const { dataSources } = (await response.json()) as ListKnowledgeSourcesResponse;

        const text = yamlStringify(
            dataSources.map((ds) => {
                const currentVersion = ds.versions.find(({ isCurrent }) => isCurrent)?.label;
                return currentVersion ? { ...ds, currentVersion } : ds;
            })
        );

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${dataSources.length} data sources in the MongoDB Assistant knowledge base.`,
                text
            ),
        };
    }
}
