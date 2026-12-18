import createClient from "openapi-fetch";
import type { FetchOptions, Client, Middleware } from "openapi-fetch";
import { ApiClientError } from "./apiClientError.js";
import type { components, paths, operations } from "./openapi.js";
import type { TelemetryEvent, TelemetryCommonProperties } from "@mongodb-js/mcp-types";
import type { LoggerBase } from "@mongodb-js/mcp-core";
import type { Credentials, AuthProvider } from "./auth/authProvider.js";

const ATLAS_API_VERSION = "2025-03-12";
const DEFAULT_SEND_TIMEOUT_MS = 5_000;

/**
 * The `fetch`/`Request` pair used for Atlas API and OAuth token requests.
 * Always injected by embedders so they can supply the platform
 * `fetch`/`Request` (which pools connections) or a proxy-aware
 * implementation.
 */
export type HttpClient = {
    fetch: typeof fetch;
    Request: typeof globalThis.Request;
};

export interface ApiClientOptions {
    baseUrl: string;
    /**
     * The User-Agent header value sent with every Atlas API and OAuth token
     * request. Always injected by embedders (no default is constructed here).
     */
    userAgent: string;
    credentials?: Credentials;
    requestContext?: RequestContext;
    /**
     * Whether this deployment can determine the caller's public IP address via the
     * `api/private/ipinfo` endpoint. Embedders whose network position makes the
     * lookup unavailable or meaningless (e.g. the Atlas-hosted MCP server, where the
     * "current IP" would be the server pod's egress IP rather than the end user's
     * machine) should set this to `false` so tools skip automatic IP access list
     * setup and direct users to provide IP addresses explicitly.
     */
    supportsCurrentIpLookup?: boolean;
    /**
     * The `fetch`/`Request` pair used for Atlas API and OAuth token requests.
     * Always injected by embedders so they can supply the platform
     * `fetch`/`Request` (which pools connections) or a proxy-aware
     * implementation.
     */
    httpClient: HttpClient;
}

type RequestContext = {
    headers?: Record<string, string | string[] | undefined>;
};

/**
 * Per-request context passed to the auto-generated Atlas API methods, mirroring
 * `ToolRequest.headers`. When provided, its headers (e.g. the `x-request-id`
 * forwarded from the incoming MCP request) are merged into the outgoing Atlas
 * API request.
 */
export type ApiClientRequestContext = {
    headers?: Record<string, unknown>;
};

/**
 * Allowlist of incoming MCP request header names that may be forwarded to outgoing
 * Atlas API requests. Kept intentionally minimal to avoid propagating hop-by-hop
 * headers (e.g. `host`, `content-length`), cookies, or other sensitive/irrelevant
 * headers. Comparison is case-insensitive, so entries must be lowercase.
 */
const FORWARDABLE_REQUEST_HEADERS: ReadonlySet<string> = new Set(["x-request-id"]);

/**
 * The construction input for {@link ApiClient}: field-specific options plus
 * the injected logger and an optionally-supplied auth provider. `authProvider`
 * is omitted when the client is unauthenticated (e.g. anonymous telemetry) —
 * the client no longer derives one from `options.credentials`; call sites that
 * need auth build the provider explicitly (e.g. via {@link AuthProviderFactory}).
 */
export type ApiClientConstruction = {
    /** Field-specific client options (base URL, user agent, http client, ...). */
    options: ApiClientOptions;
    /** Logger used by the client and its auth provider. */
    logger: LoggerBase;
    /**
     * The auth strategy for Atlas API requests. Omit when the client is not
     * authenticated (no auth headers, `isAuthConfigured()` returns `false`).
     */
    authProvider?: AuthProvider;
};

export class ApiClient {
    private readonly options: {
        baseUrl: string;
        userAgent: string;
        supportsCurrentIpLookup: boolean;
    };

    private readonly httpClient: HttpClient;

    private client: Client<paths>;

    readonly logger: LoggerBase;
    readonly authProvider?: AuthProvider;

    public isAuthConfigured(): boolean {
        return !!this.authProvider;
    }

    constructor({ options, logger, authProvider }: ApiClientConstruction) {
        this.logger = logger;
        this.authProvider = authProvider;
        this.httpClient = options.httpClient;
        this.options = {
            baseUrl: options.baseUrl,
            userAgent: options.userAgent,
            supportsCurrentIpLookup: options.supportsCurrentIpLookup ?? true,
        };

        this.client = createClient<paths>({
            baseUrl: this.options.baseUrl,
            headers: {
                "User-Agent": this.options.userAgent,
                Accept: `application/vnd.atlas.${ATLAS_API_VERSION}+json`,
            },
            fetch: options.httpClient.fetch,
            Request: options.httpClient.Request,
        });

        if (this.isAuthConfigured()) {
            this.client.use(this.createAuthMiddleware());
        }
    }

    private createAuthMiddleware(): Middleware {
        return {
            onRequest: async ({ request, schemaPath }): Promise<Request | undefined> => {
                if (schemaPath.startsWith("/api/private/unauth") || schemaPath.startsWith("/api/oauth")) {
                    return undefined;
                }

                try {
                    const authHeaders = (await this.authProvider?.getAuthHeaders()) ?? {};
                    for (const [key, value] of Object.entries(authHeaders)) {
                        request.headers.set(key, value);
                    }
                    return request;
                } catch {
                    // ignore not available tokens, API will return 401
                    return undefined;
                }
            },
        };
    }

    public async validateAuthConfig(): Promise<void> {
        await this.authProvider?.validate();
    }

    public async close(): Promise<void> {
        await this.authProvider?.revoke();
    }

    /**
     * Merges allowlisted headers from an optional `ApiClientRequestContext` into the
     * provided request options. Only headers in `FORWARDABLE_REQUEST_HEADERS` with a
     * string value are forwarded (e.g. `x-request-id`); all other incoming headers are
     * ignored. Headers already present in `options` take precedence over those coming
     * from the context. Used by the auto-generated Atlas API methods.
     */
    private applyRequestContext<Options>(options: Options, context?: ApiClientRequestContext): Options {
        const contextHeaders = context?.headers;
        if (!contextHeaders) {
            return options;
        }

        const forwardedHeaders: Record<string, string> = {};
        for (const [name, value] of Object.entries(contextHeaders)) {
            if (typeof value === "string" && FORWARDABLE_REQUEST_HEADERS.has(name.toLowerCase())) {
                forwardedHeaders[name] = value;
            }
        }
        if (Object.keys(forwardedHeaders).length === 0) {
            return options;
        }

        const existingHeaders = (options as { headers?: Record<string, unknown> } | undefined)?.headers;
        return {
            ...(options as object),
            headers: { ...forwardedHeaders, ...existingHeaders },
        } as Options;
    }

    public get supportsCurrentIpLookup(): boolean {
        return this.options.supportsCurrentIpLookup;
    }

    public async getIpInfo(): Promise<{
        currentIpv4Address: string;
    }> {
        if (!this.supportsCurrentIpLookup) {
            throw new Error(
                "This deployment does not support current IP detection. Provide the IP addresses to allow explicitly."
            );
        }

        const authHeaders = (await this.authProvider?.getAuthHeaders()) ?? {};

        const endpoint = "api/private/ipinfo";
        const url = new URL(endpoint, this.options.baseUrl);
        const response = await this.httpClient.fetch(url, {
            method: "GET",
            headers: {
                ...authHeaders,
                Accept: "application/json",
                "User-Agent": this.options.userAgent,
            },
        });

        if (!response.ok) {
            throw await ApiClientError.fromResponse(response);
        }

        return (await response.json()) as Promise<{
            currentIpv4Address: string;
        }>;
    }

    public async sendEvents(
        events: TelemetryEvent<TelemetryCommonProperties>[],
        { signal = AbortSignal.timeout(DEFAULT_SEND_TIMEOUT_MS) }: { signal?: AbortSignal } = {}
    ): Promise<void> {
        if (!this.isAuthConfigured()) {
            await this.sendUnauthEvents(events, signal);
            return;
        }

        try {
            await this.sendAuthEvents(events, signal);
        } catch (error) {
            if (error instanceof ApiClientError) {
                if (error.response.status !== 401) {
                    throw error;
                }
            }

            // send unauth events if any of the following are true:
            // 1: the token is not valid (not ApiClientError)
            // 2: if the api responded with 401 (ApiClientError with status 401)
            await this.sendUnauthEvents(events, signal);
        }
    }

    private async sendAuthEvents(
        events: TelemetryEvent<TelemetryCommonProperties>[],
        signal?: AbortSignal
    ): Promise<void> {
        const authHeaders = await this.authProvider?.getAuthHeaders();
        if (!authHeaders) {
            throw new Error("No access token available");
        }
        const authUrl = new URL("api/private/v1.0/telemetry/events", this.options.baseUrl);
        const response = await this.httpClient.fetch(authUrl, {
            method: "POST",
            headers: {
                ...authHeaders,
                Accept: "application/json",
                "Content-Type": "application/json",
                "User-Agent": this.options.userAgent,
            },
            body: JSON.stringify(events),
            signal,
        });

        if (!response.ok) {
            throw await ApiClientError.fromResponse(response);
        }
    }

    private async sendUnauthEvents(
        events: TelemetryEvent<TelemetryCommonProperties>[],
        signal?: AbortSignal
    ): Promise<void> {
        const headers: Record<string, string> = {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": this.options.userAgent,
        };

        const unauthUrl = new URL("api/private/unauth/telemetry/events", this.options.baseUrl);
        const response = await this.httpClient.fetch(unauthUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(events),
            signal,
        });

        if (!response.ok) {
            throw await ApiClientError.fromResponse(response);
        }
    }

    // DO NOT EDIT. This is auto-generated code.
    /* eslint-disable @typescript-eslint/no-unsafe-assignment */
    async listClusterDetails(
        options?: FetchOptions<operations["listClusterDetails"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedOrgGroupView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/clusters",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listGroups(
        options?: FetchOptions<operations["listGroups"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedAtlasGroupView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createGroup(
        options: FetchOptions<operations["createGroup"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["Group"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteGroup(options: FetchOptions<operations["deleteGroup"]>, context?: ApiClientRequestContext) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getGroup(
        options: FetchOptions<operations["getGroup"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["Group"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listAccessListEntries(
        options: FetchOptions<operations["listGroupAccessListEntries"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedNetworkAccessView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/accessList",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createAccessListEntry(
        options: FetchOptions<operations["createGroupAccessListEntry"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedNetworkAccessView"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/accessList",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteAccessListEntry(
        options: FetchOptions<operations["deleteGroupAccessListEntry"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/accessList/{entryValue}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getAccessListEntry(
        options: FetchOptions<operations["getGroupAccessListEntry"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["NetworkPermissionEntry"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/accessList/{entryValue}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listAlerts(
        options: FetchOptions<operations["listGroupAlerts"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedAlertView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/alerts",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createCloudProviderAccess(
        options: FetchOptions<operations["createGroupCloudProviderAccess"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["CloudProviderAccessRole"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/cloudProviderAccess",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async authorizeProviderAccessRole(
        options: FetchOptions<operations["authorizeGroupCloudProviderAccessRole"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["CloudProviderAccessRole"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/cloudProviderAccess/{roleId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listClusters(
        options: FetchOptions<operations["listGroupClusters"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedClusterDescription20240805"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createCluster(
        options: FetchOptions<operations["createGroupCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ClusterDescription20240805"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/clusters",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async upgradeTenantUpgrade(
        options: FetchOptions<operations["upgradeGroupClusterTenantUpgrade"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["LegacyAtlasCluster"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/clusters/tenantUpgrade",
            this.applyRequestContext(
                { ...options, headers: { Accept: "application/vnd.atlas.2023-01-01+json", ...options?.headers } },
                context
            )
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteCluster(options: FetchOptions<operations["deleteGroupCluster"]>, context?: ApiClientRequestContext) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getCluster(
        options: FetchOptions<operations["getGroupCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ClusterDescription20240805"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateCluster(
        options: FetchOptions<operations["updateGroupCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ClusterDescription20240805"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listDropIndexSuggestions(
        options: FetchOptions<operations["listGroupClusterPerformanceAdvisorDropIndexSuggestions"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["EnvelopedDropIndexSuggestionsResponse"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}/performanceAdvisor/dropIndexSuggestions",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listSchemaAdvice(
        options: FetchOptions<operations["listGroupClusterPerformanceAdvisorSchemaAdvice"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["EnvelopedSchemaAdvisorResponse"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}/performanceAdvisor/schemaAdvice",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listClusterSuggestedIndexes(
        options: FetchOptions<operations["listGroupClusterPerformanceAdvisorSuggestedIndexes"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["EnvelopedPerformanceAdvisorResponse"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}/performanceAdvisor/suggestedIndexes",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listQueryShapeSummaries(
        options: FetchOptions<operations["listGroupClusterQueryShapeInsightSummaries"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["QueryStatsSummaryListResponse"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}/queryShapeInsights/summaries",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listCollStatMeasurements(
        options: FetchOptions<operations["listGroupClusterCollStatMeasurements"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["MeasurementsCollStatsLatencyCluster"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{clusterName}/{clusterView}/{databaseName}/{collectionName}/collStats/measurements",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async downloadClusterLog(
        options: FetchOptions<operations["downloadGroupClusterLog"]>,
        context?: ApiClientRequestContext
    ): Promise<ReadableStream<Uint8Array>> {
        const { error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/clusters/{hostName}/logs/{logName}.gz",
            this.applyRequestContext(
                {
                    ...options,
                    parseAs: "stream",
                    headers: { Accept: "application/vnd.atlas.2023-02-01+gzip", ...options?.headers },
                },
                context
            )
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        if (!response.body) {
            throw new Error("downloadClusterLog returned an empty response body.");
        }
        return response.body;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async listCustomDbRoles(
        options: FetchOptions<operations["listGroupCustomDbRoleRoles"]>,
        context?: ApiClientRequestContext
    ) {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/customDBRoles/roles",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createCustomDbRole(
        options: FetchOptions<operations["createGroupCustomDbRoleRole"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["UserCustomDBRole"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/customDBRoles/roles",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteCustomDbRole(
        options: FetchOptions<operations["deleteGroupCustomDbRoleRole"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/customDBRoles/roles/{roleName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getCustomDbRole(
        options: FetchOptions<operations["getGroupCustomDbRoleRole"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["UserCustomDBRole"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/customDBRoles/roles/{roleName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateCustomDbRole(
        options: FetchOptions<operations["updateGroupCustomDbRoleRole"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["UserCustomDBRole"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/customDBRoles/roles/{roleName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listDatabaseUsers(
        options: FetchOptions<operations["listGroupDatabaseUsers"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedApiAtlasDatabaseUserView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/databaseUsers",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createDatabaseUser(
        options: FetchOptions<operations["createGroupDatabaseUser"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["CloudDatabaseUser"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/databaseUsers",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteDatabaseUser(
        options: FetchOptions<operations["deleteGroupDatabaseUser"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/databaseUsers/{databaseName}/{username}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async updateDatabaseUser(
        options: FetchOptions<operations["updateGroupDatabaseUser"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["CloudDatabaseUser"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/databaseUsers/{databaseName}/{username}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getAccessHistoryCluster(
        options: FetchOptions<operations["getGroupDbAccessHistoryCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["MongoDBAccessLogsList"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/dbAccessHistory/clusters/{clusterName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getAccessHistoryProcess(
        options: FetchOptions<operations["getGroupDbAccessHistoryProcess"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["MongoDBAccessLogsList"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/dbAccessHistory/processes/{hostname}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getEncryptionAtRest(
        options: FetchOptions<operations["getGroupEncryptionAtRest"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["EncryptionAtRest"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/encryptionAtRest",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateEncryptionAtRest(
        options: FetchOptions<operations["updateGroupEncryptionAtRest"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["EncryptionAtRest"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/encryptionAtRest",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listGroupEvents(
        options: FetchOptions<operations["listGroupEvents"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["GroupPaginatedEventView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/events",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listFlexClusters(
        options: FetchOptions<operations["listGroupFlexClusters"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedFlexClusters20241113"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/flexClusters",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createFlexCluster(
        options: FetchOptions<operations["createGroupFlexCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["FlexClusterDescription20241113"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/flexClusters",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteFlexCluster(
        options: FetchOptions<operations["deleteGroupFlexCluster"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/flexClusters/{name}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getFlexCluster(
        options: FetchOptions<operations["getGroupFlexCluster"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["FlexClusterDescription20241113"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/flexClusters/{name}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async tenantUpgrade(
        options: FetchOptions<operations["tenantGroupFlexClusterUpgrade"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["FlexClusterDescription20241113"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/flexClusters:tenantUpgrade",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getIndexMeasurements(
        options: FetchOptions<operations["getGroupHostFtsMetricIndexMeasurements"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["MeasurementsIndexes"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/hosts/{processId}/fts/metrics/indexes/{databaseName}/{collectionName}/{indexName}/measurements",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listGroupProcesses(
        options: FetchOptions<operations["listGroupProcesses"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedHostView_Atlas"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listDatabases(
        options: FetchOptions<operations["listGroupProcessDatabases"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedDatabaseView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/databases",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getDatabaseMeasurements(
        options: FetchOptions<operations["getGroupProcessDatabaseMeasurements"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ApiMeasurementsGeneralView_Atlas"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/databases/{databaseName}/measurements",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listProcessDisks(
        options: FetchOptions<operations["listGroupProcessDisks"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedDiskPartitionView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/disks",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getProcessDiskMeasurements(
        options: FetchOptions<operations["getGroupProcessDiskMeasurements"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ApiMeasurementsGeneralView_Atlas"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/disks/{partitionName}/measurements",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getProcessMeasurements(
        options: FetchOptions<operations["getGroupProcessMeasurements"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["ApiMeasurementsGeneralView_Atlas"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/measurements",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listSlowQueryLogs(
        options: FetchOptions<operations["listGroupProcessPerformanceAdvisorSlowQueryLogs"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PerformanceAdvisorSlowQueryList"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/processes/{processId}/performanceAdvisor/slowQueryLogs",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async requestSampleDatasetLoad(
        options: FetchOptions<operations["requestGroupSampleDatasetLoad"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["SampleDatasetStatus"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/sampleDatasetLoad/{name}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getSampleDatasetLoad(
        options: FetchOptions<operations["getGroupSampleDatasetLoad"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["SampleDatasetStatus"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/sampleDatasetLoad/{sampleDatasetId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listStreamWorkspaces(
        options: FetchOptions<operations["listGroupStreamWorkspaces"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedApiStreamsTenantView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createStreamWorkspace(
        options: FetchOptions<operations["createGroupStreamWorkspace"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsTenant"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getAccountDetails(
        options: FetchOptions<operations["getGroupStreamAccountDetails"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["AccountDetails"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/accountDetails",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listPrivateLinkConnections(
        options: FetchOptions<operations["listGroupStreamPrivateLinkConnections"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedApiStreamsPrivateLinkView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/privateLinkConnections",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createPrivateLinkConnection(
        options: FetchOptions<operations["createGroupStreamPrivateLinkConnection"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsPrivateLinkConnection"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/privateLinkConnections",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deletePrivateLinkConnection(
        options: FetchOptions<operations["deleteGroupStreamPrivateLinkConnection"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/streams/privateLinkConnections/{connectionId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getPrivateLinkConnection(
        options: FetchOptions<operations["getGroupStreamPrivateLinkConnection"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsPrivateLinkConnection"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/privateLinkConnections/{connectionId}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteVpcPeeringConnection(
        options: FetchOptions<operations["deleteGroupStreamVpcPeeringConnection"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/streams/vpcPeeringConnections/{id}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async acceptVpcPeeringConnection(
        options: FetchOptions<operations["acceptGroupStreamVpcPeeringConnection"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/vpcPeeringConnections/{id}:accept",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async rejectVpcPeeringConnection(
        options: FetchOptions<operations["rejectGroupStreamVpcPeeringConnection"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/vpcPeeringConnections/{id}:reject",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteStreamWorkspace(
        options: FetchOptions<operations["deleteGroupStreamWorkspace"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getStreamWorkspace(
        options: FetchOptions<operations["getGroupStreamWorkspace"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsTenant"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateStreamWorkspace(
        options: FetchOptions<operations["updateGroupStreamWorkspace"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsTenant"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async downloadAuditLogs(
        options: FetchOptions<operations["downloadGroupStreamAuditLogs"]>,
        context?: ApiClientRequestContext
    ): Promise<ReadableStream<Uint8Array>> {
        const { error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/auditLogs",
            this.applyRequestContext(
                {
                    ...options,
                    parseAs: "stream",
                    headers: { Accept: "application/vnd.atlas.2023-02-01+gzip", ...options?.headers },
                },
                context
            )
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        if (!response.body) {
            throw new Error("downloadAuditLogs returned an empty response body.");
        }
        return response.body;
    }

    async listStreamConnections(
        options: FetchOptions<operations["listGroupStreamConnections"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedApiStreamsConnectionView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/connections",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createStreamConnection(
        options: FetchOptions<operations["createGroupStreamConnection"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsConnection"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/connections",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteStreamConnection(
        options: FetchOptions<operations["deleteGroupStreamConnection"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/connections/{connectionName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getStreamConnection(
        options: FetchOptions<operations["getGroupStreamConnection"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsConnection"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/connections/{connectionName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateStreamConnection(
        options: FetchOptions<operations["updateGroupStreamConnection"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsConnection"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/connections/{connectionName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async createStreamProcessor(
        options: FetchOptions<operations["createGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsProcessor"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async deleteStreamProcessor(
        options: FetchOptions<operations["deleteGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.DELETE(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getStreamProcessor(
        options: FetchOptions<operations["getGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsProcessorWithStats"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async updateStreamProcessor(
        options: FetchOptions<operations["updateGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsProcessorWithStats"]> {
        const { data, error, response } = await this.client.PATCH(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async startStreamProcessor(
        options: FetchOptions<operations["startGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}:start",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async startStreamProcessorWith(
        options: FetchOptions<operations["startGroupStreamProcessorWith"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}:startWith",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
    async stopStreamProcessor(
        options: FetchOptions<operations["stopGroupStreamProcessor"]>,
        context?: ApiClientRequestContext
    ) {
        const { error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processor/{processorName}:stop",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
    }

    async getStreamProcessors(
        options: FetchOptions<operations["getGroupStreamProcessors"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedApiStreamsStreamProcessorWithStatsView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}/processors",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async downloadOperationalLogs(
        options: FetchOptions<operations["downloadGroupStreamOperationalLogs"]>,
        context?: ApiClientRequestContext
    ): Promise<ReadableStream<Uint8Array>> {
        const { error, response } = await this.client.GET(
            "/api/atlas/v2/groups/{groupId}/streams/{tenantName}:downloadOperationalLogs",
            this.applyRequestContext(
                {
                    ...options,
                    parseAs: "stream",
                    headers: { Accept: "application/vnd.atlas.2025-03-12+gzip", ...options?.headers },
                },
                context
            )
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        if (!response.body) {
            throw new Error("downloadOperationalLogs returned an empty response body.");
        }
        return response.body;
    }

    async withStreamSampleConnections(
        options: FetchOptions<operations["withGroupStreamSampleConnections"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["StreamsTenant"]> {
        const { data, error, response } = await this.client.POST(
            "/api/atlas/v2/groups/{groupId}/streams:withSampleConnections",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async listOrgs(
        options?: FetchOptions<operations["listOrgs"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedOrganizationView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/orgs",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }

    async getOrgGroups(
        options: FetchOptions<operations["getOrgGroups"]>,
        context?: ApiClientRequestContext
    ): Promise<components["schemas"]["PaginatedAtlasGroupView"]> {
        const { data, error, response } = await this.client.GET(
            "/api/atlas/v2/orgs/{orgId}/groups",
            this.applyRequestContext(options, context)
        );
        if (error) {
            throw ApiClientError.fromError({ response, error });
        }
        return data;
    }
    /* eslint-enable @typescript-eslint/no-unsafe-assignment */
    // DO NOT EDIT. This is auto-generated code.
}
