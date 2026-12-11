import type { LanguageModel } from "ai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createAzure } from "@ai-sdk/azure";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";

const GROVE_BASE_URL = "https://grove-gateway-prod.azure-api.net/grove-foundry-prod";

export interface Model<VercelModel extends LanguageModel = LanguageModel> {
    readonly modelName: string;
    readonly provider: string;
    readonly displayName: string;
    isAvailable(): boolean;
    getModel(): VercelModel;
}

export class OpenAIModel implements Model {
    readonly provider = "OpenAI";
    readonly displayName: string;

    constructor(readonly modelName: string) {
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_OPEN_AI_API_KEY;
    }

    getModel(): LanguageModel {
        return createOpenAI({
            apiKey: process.env.MDB_OPEN_AI_API_KEY,
        }).chat(this.modelName);
    }
}

export class AzureOpenAIModel implements Model {
    readonly provider = "Azure";
    readonly displayName: string;

    constructor(readonly modelName: string) {
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_AZURE_OPEN_AI_API_KEY && !!process.env.MDB_AZURE_OPEN_AI_API_URL;
    }

    getModel(): LanguageModel {
        return createAzure({
            baseURL: process.env.MDB_AZURE_OPEN_AI_API_URL,
            apiKey: process.env.MDB_AZURE_OPEN_AI_API_KEY,
            useDeploymentBasedUrls: true,
            apiVersion: "2024-12-01-preview",
        }).chat(this.modelName);
    }
}

export class GeminiModel implements Model {
    readonly provider = "Google";
    readonly displayName: string;

    constructor(readonly modelName: string) {
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_GEMINI_API_KEY;
    }

    getModel(): LanguageModel {
        return createGoogleGenerativeAI({
            apiKey: process.env.MDB_GEMINI_API_KEY,
        }).chat(this.modelName);
    }
}

export class GroveOpenAICompatibleModel implements Model {
    readonly provider: string;
    readonly displayName: string;

    constructor(
        readonly modelName: string,
        providerName: string
    ) {
        this.provider = `Grove/${providerName}`;
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_GROVE_API_KEY;
    }

    getModel(): LanguageModel {
        const apiKey = getGroveApiKey();
        return createOpenAI({
            baseURL: `${GROVE_BASE_URL}/openai/v1`,
            apiKey,
            headers: { "api-key": apiKey },
        }).chat(this.modelName);
    }
}

/**
 * OpenAI model served by Grove through the Responses API. Newer reasoning models
 * (e.g. gpt-6-luna) reject function tools on /chat/completions.
 */
export class GroveOpenAIResponsesModel implements Model {
    readonly provider = "Grove/OpenAI";
    readonly displayName: string;

    constructor(readonly modelName: string) {
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_GROVE_API_KEY;
    }

    getModel(): LanguageModel {
        const apiKey = getGroveApiKey();
        const model = createOpenAI({
            baseURL: `${GROVE_BASE_URL}/openai/v1`,
            apiKey,
            headers: { "api-key": apiKey },
        }).responses(this.modelName);

        return wrapLanguageModel({
            model,
            middleware: [
                // Don't rely on server-side storage of responses: with store disabled, the
                // SDK round-trips encrypted reasoning items between tool-calling steps instead.
                defaultSettingsMiddleware({
                    settings: { providerOptions: { openai: { store: false } } },
                }),
                // The Responses API treats function tools as strict unless told otherwise,
                // which makes every optional parameter required and has the model invent
                // placeholder values for them. MCP clients send non-strict tool schemas.
                {
                    specificationVersion: "v3",
                    transformParams: ({ params }) =>
                        Promise.resolve({
                            ...params,
                            tools: params.tools?.map((tool) =>
                                tool.type === "function" ? { ...tool, strict: false } : tool
                            ),
                        }),
                },
            ],
        });
    }
}

export class GroveAnthropicModel implements Model {
    readonly provider = "Grove/Anthropic";
    readonly displayName: string;

    constructor(readonly modelName: string) {
        this.displayName = `${this.provider} - ${modelName}`;
    }

    isAvailable(): boolean {
        return !!process.env.MDB_GROVE_API_KEY;
    }

    getModel(): LanguageModel {
        const apiKey = getGroveApiKey();
        return createAnthropic({
            baseURL: `${GROVE_BASE_URL}/anthropic/v1`,
            apiKey,
            headers: { "api-key": apiKey },
        }).languageModel(this.modelName);
    }
}

function getGroveApiKey(): string {
    const apiKey = process.env.MDB_GROVE_API_KEY;
    if (!apiKey) {
        throw new Error("MDB_GROVE_API_KEY is not set");
    }
    return apiKey;
}

const ALL_TESTABLE_MODELS: Model[] = [
    new GroveOpenAIResponsesModel("gpt-6-luna"),
    //new GroveOpenAICompatibleModel("DeepSeek-V4-Pro", "DeepSeek"),
    //new GroveOpenAICompatibleModel("Kimi-K2.6", "Kimi"),
    //new GroveOpenAICompatibleModel("grok-4-20-reasoning", "Grok"),
    //new GroveAnthropicModel("claude-sonnet-4-6"),
];

export function getAvailableModels(): Model[] {
    return ALL_TESTABLE_MODELS.filter((model) => model.isAvailable());
}
