import { z } from "zod";
import type { CallToolResult } from "@mongodb-js/mcp-types";
import { formatUntrustedData } from "@mongodb-js/mcp-core";
import type { ToolArgs } from "@mongodb-js/mcp-core";
import type { OperationType, ToolCategory } from "@mongodb-js/mcp-types";
import { LogId } from "@mongodb-js/mcp-core";
import { AssistantToolBase } from "../../assistantTool.js";
import { stringify as yamlStringify } from "yaml";

export const SearchKnowledgeToolArgs = {
    query: z
        .string()
        .describe(
            "A natural language query to search for in the MongoDB Assistant knowledge base. This should be a single question or a topic that is relevant to the user's MongoDB use case."
        ),
    limit: z.number().min(1).max(100).optional().default(5).describe("The maximum number of results to return"),
    dataSources: z
        .array(
            z.object({
                name: z.string().describe("The name of the data source"),
                versionLabel: z.string().optional().describe("The version label of the data source"),
            })
        )
        .optional()
        .describe(
            `A list of one or more data sources to limit the search to. You can specify a specific version of a data source by providing the version label. If not provided, the latest version of all data sources will be searched. Available data sources and their versions can be listed by calling the list-knowledge-sources tool.`
        ),
};

type SearchKnowledgeResponse = {
    /** A list of search results */
    results: {
        /** The URL of the search result */
        url: string;
        /** The page title of the search result */
        title: string;
        /** The text of the page chunk returned from the search */
        text: string;
        /** Metadata for the search result */
        metadata: {
            /** A list of tags that describe the page */
            tags: string[];
            /** Additional metadata */
            [key: string]: unknown;
        };
    }[];
};

export const SearchKnowledgeToolName = "search-knowledge";

export class SearchKnowledgeTool extends AssistantToolBase {
    static toolName = SearchKnowledgeToolName;
    static category: ToolCategory = "assistant";
    static operationType: OperationType = "read";
    public title = "Search MongoDB Knowledge Base";
    public description =
        "Search for information in the MongoDB Assistant knowledge base. This includes official documentation, curated expert guidance, and other resources provided by MongoDB. Supports filtering by data source and version.";
    public argsShape(): typeof SearchKnowledgeToolArgs {
        return SearchKnowledgeToolArgs;
    }

    protected async execute(args: ToolArgs<ReturnType<typeof this.argsShape>>): Promise<CallToolResult> {
        const response = await this.callAssistantApi({
            method: "POST",
            endpoint: "content/search",
            body: args,
        });
        if (!response.ok) {
            const message = `Failed to search knowledge base: ${response.statusText}`;
            this.server.logger.debug({
                id: LogId.assistantSearchKnowledgeError,
                context: "assistant-search-knowledge",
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
        const { results } = (await response.json()) as SearchKnowledgeResponse;

        const text = yamlStringify(results);

        return {
            content: formatUntrustedData(
                this.server.config,
                `Found ${results.length} results in the MongoDB Assistant knowledge base.`,
                text
            ),
        };
    }
}
