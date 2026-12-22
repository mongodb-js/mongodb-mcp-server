import { describe, it, expect, afterEach } from "vitest";
import { type UserConfig, UserConfigSchema } from "@mongodb-js/mcp-cli";
import { parseUserConfig, defaultParserOptions } from "@mongodb-js/mcp-cli";
import {
    getLogPath,
    getExportsPath,
    onlyLowerThanBaseValueOverride,
    onlySubsetOfBaseValueOverride,
    createKeychainFromConfig,
} from "@mongodb-js/mcp-cli";
import type { Secret } from "@mongodb-js/mcp-core";
import { createEnvironment, useClearEnvironment } from "@mongodb-js/mcp-test-utils";
import path from "path";
import { TRANSPORT_PAYLOAD_LIMITS } from "@mongodb-js/mcp-cli";
import { getConfigMeta } from "@mongodb-js/mcp-cli";

// Expected hardcoded values (what we had before)
const expectedDefaults = {
    apiBaseUrl: "https://cloud.mongodb.com/",
    assistantBaseUrl: "https://knowledge.mongodb.com/api/v1/",
    logPath: getLogPath(),
    exportsPath: getExportsPath(),
    exportTimeoutMs: 5 * 60 * 1000, // 5 minutes
    exportCleanupIntervalMs: 2 * 60 * 1000, // 2 minutes
    disabledTools: [],
    telemetry: "enabled",
    telemetrySource: "mdbmcp",
    readOnly: false,
    indexCheck: false,
    disableUntrustedDataWarning: false,
    disableServerSideJs: true,
    deepInspect: true,
    confirmationRequiredTools: [
        "atlas-create-access-list",
        "atlas-create-db-user",
        "drop-database",
        "drop-collection",
        "delete-many",
        "drop-index",
        "atlas-streams-manage",
        "atlas-streams-teardown",
    ],
    elicitationTimeoutMs: 5 * 60 * 1000, // 5 minutes
    transport: "stdio",
    httpPort: 3000,
    httpHost: "127.0.0.1",
    mcpClientLogLevel: "debug",
    loggers: ["disk", "mcp"],
    maxActiveConnections: 10,
    connectionIdleTimeoutMs: 600000,
    connectionConnectTimeoutMs: 600000,
    connectionScope: "session",
    maxSessions: 1000,
    idleTimeoutMs: 600000,
    notificationTimeoutMs: 540000,
    evictionIdleGraceMS: 120000,
    externallyManagedSessions: false,
    httpHeaders: {},
    connectionStrings: {},
    dangerousHostBinding: false,
    httpBodyLimit: TRANSPORT_PAYLOAD_LIMITS.http,
    maxDocumentsPerQuery: 100,
    maxBytesPerQuery: 16 * 1024 * 1024, // ~16 mb
    atlasTemporaryDatabaseUserLifetimeMs: 4 * 60 * 60 * 1000, // 4 hours
    atlasClusterLogMaxScanBytes: 128 * 1024 * 1024,
    voyageApiKey: "",
    previewFeatures: [],
    dryRun: false,
    allowRequestOverrides: false,
    httpResponseType: "sse",
    monitoringServerFeatures: ["health-check"],
    queryCountTimeoutMs: 10000,
    aggregationCountTimeoutMs: 60000,
};

const CONFIG_FIXTURES = {
    VALID: path.resolve(import.meta.dirname, "fixtures", "valid-config.json"),
    WITH_INVALID_VALUE: path.resolve(import.meta.dirname, "fixtures", "config-with-invalid-value.json"),
    NAMED_CONNECTIONS: path.resolve(import.meta.dirname, "fixtures", "named-connections-config.json"),
};

describe("config", () => {
    describe("defaults", () => {
        useClearEnvironment("MDB_MCP_");

        it("should generate defaults from UserConfigSchema that match expected values", () => {
            expect(UserConfigSchema.parse({})).toStrictEqual(expectedDefaults);
        });

        it("should generate defaults when no config sources are populated", () => {
            expect(parseUserConfig({ args: [] })).toStrictEqual({
                parsed: expectedDefaults,
                warnings: [],
                error: undefined,
            });
        });

        it("can override defaults in the schema and those are populated instead", () => {
            expect(
                parseUserConfig({
                    args: [],
                    overrides: {
                        exportTimeoutMs: UserConfigSchema.shape.exportTimeoutMs.default(123),
                    },
                })
            ).toStrictEqual({
                parsed: {
                    ...expectedDefaults,
                    exportTimeoutMs: 123,
                },
                warnings: [],
                error: undefined,
            });
        });
    });

    describe("env var parsing", () => {
        const { setVariable, clearVariables } = createEnvironment();

        afterEach(() => {
            clearVariables();
        });

        describe("mongodb urls", () => {
            it("should not try to parse a multiple-host urls", () => {
                setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://user:password@host1,host2,host3/");
                const { parsed: actual } = parseUserConfig({ args: [] });
                expect(actual?.connectionString).toEqual("mongodb://user:password@host1,host2,host3/");
                expect(actual?.connectionStrings).toEqual({
                    preconfigured: "mongodb://user:password@host1,host2,host3/",
                });
            });
        });

        describe("named connection strings", () => {
            it("parses MDB_MCP_CONNECTION_STRINGS as a JSON object", () => {
                setVariable(
                    "MDB_MCP_CONNECTION_STRINGS",
                    JSON.stringify({
                        analytics: "mongodb://user:password@host1,host2/",
                        "orders.replica_1": "mongodb+srv://cluster.example.com/",
                    })
                );
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(error).toBeUndefined();
                expect(actual?.connectionStrings).toEqual({
                    analytics: "mongodb://user:password@host1,host2/",
                    "orders.replica_1": "mongodb+srv://cluster.example.com/",
                });
            });

            it("is empty when not set", () => {
                const { parsed: actual } = parseUserConfig({ args: [] });
                expect(actual?.connectionStrings).toEqual({});
            });

            it("accepts a preconfigured entry", () => {
                setVariable(
                    "MDB_MCP_CONNECTION_STRINGS",
                    JSON.stringify({ preconfigured: "mongodb://localhost", analytics: "mongodb://analytics/" })
                );
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(error).toBeUndefined();
                expect(actual?.connectionStrings).toEqual({
                    preconfigured: "mongodb://localhost",
                    analytics: "mongodb://analytics/",
                });
            });

            it("adds MDB_MCP_CONNECTION_STRING as the preconfigured entry", () => {
                setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://localhost");
                setVariable("MDB_MCP_CONNECTION_STRINGS", JSON.stringify({ analytics: "mongodb://analytics/" }));
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(error).toBeUndefined();
                expect(actual?.connectionStrings).toEqual({
                    preconfigured: "mongodb://localhost",
                    analytics: "mongodb://analytics/",
                });
            });

            it("rejects MDB_MCP_CONNECTION_STRING together with a preconfigured entry", () => {
                setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://user:s3cr3t@one/");
                setVariable("MDB_MCP_CONNECTION_STRINGS", JSON.stringify({ preconfigured: "mongodb://two/" }));
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(actual).toBeUndefined();
                expect(error).toContain("connectionStrings.preconfigured");
                expect(error).not.toContain("s3cr3t");
            });

            it("rejects a value that is not JSON without echoing it", () => {
                setVariable("MDB_MCP_CONNECTION_STRINGS", "mongodb://user:s3cr3t@host/");
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(actual).toBeUndefined();
                expect(error).toContain("connectionStrings");
                expect(error).not.toContain("s3cr3t");
            });

            it.each([
                { name: "has space", reason: "characters outside the allowed set" },
                { name: "a".repeat(65), reason: "more than 64 characters" },
            ])("rejects a name with $reason", ({ name }) => {
                setVariable("MDB_MCP_CONNECTION_STRINGS", JSON.stringify({ [name]: "mongodb://localhost" }));
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(actual).toBeUndefined();
                expect(error).toContain("connectionStrings");
            });

            it("rejects an empty connection string", () => {
                setVariable("MDB_MCP_CONNECTION_STRINGS", JSON.stringify({ analytics: "" }));
                const { parsed: actual, error } = parseUserConfig({ args: [] });
                expect(actual).toBeUndefined();
                expect(error).toContain("connectionStrings");
            });
        });

        describe("string cases", () => {
            const testCases = [
                { envVar: "MDB_MCP_API_BASE_URL", property: "apiBaseUrl", value: "http://test.com" },
                { envVar: "MDB_MCP_API_CLIENT_ID", property: "apiClientId", value: "ClientIdLol" },
                { envVar: "MDB_MCP_API_CLIENT_SECRET", property: "apiClientSecret", value: "SuperClientSecret" },
                { envVar: "MDB_MCP_TELEMETRY", property: "telemetry", value: "enabled" },
                { envVar: "MDB_MCP_TELEMETRY_SOURCE", property: "telemetrySource", value: "atlasmcp" },
                { envVar: "MDB_MCP_LOG_PATH", property: "logPath", value: "/var/log" },
                { envVar: "MDB_MCP_CONNECTION_STRING", property: "connectionString", value: "mongodb://localhost" },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: true },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: "", expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: "false", expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: "true", expectedValue: true },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: "apple", expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: "FALSE", expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: 0, expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: 1, expectedValue: false },
                { envVar: "MDB_MCP_READ_ONLY", property: "readOnly", value: 100, expectedValue: false },
                { envVar: "MDB_MCP_INDEX_CHECK", property: "indexCheck", value: true },
                { envVar: "MDB_MCP_TRANSPORT", property: "transport", value: "http" },
                { envVar: "MDB_MCP_HTTP_PORT", property: "httpPort", value: 8080 },
                { envVar: "MDB_MCP_HTTP_HOST", property: "httpHost", value: "localhost" },
                { envVar: "MDB_MCP_HTTP_BODY_LIMIT", property: "httpBodyLimit", value: 10 * 1024 * 1024 },
                {
                    envVar: "MDB_MCP_ATLAS_TEMPORARY_DATABASE_USER_LIFETIME_MS",
                    property: "atlasTemporaryDatabaseUserLifetimeMs",
                    value: 12345,
                },
            ] as {
                envVar: string;
                property: keyof UserConfig;
                value: unknown;
                expectedValue?: unknown;
            }[];

            for (const { envVar, property, value, expectedValue } of testCases) {
                it(`should map ${envVar} to ${property} with value "${String(value)}" to "${String(expectedValue ?? value)}"`, () => {
                    setVariable(envVar, value);
                    const { parsed: actual } = parseUserConfig({ args: [] });
                    expect(actual?.[property]).toBe(expectedValue ?? value);
                });
            }
        });

        describe("array cases", () => {
            const testCases = [
                { envVar: "MDB_MCP_DISABLED_TOOLS", property: "disabledTools", value: "find,export" },
                { envVar: "MDB_MCP_LOGGERS", property: "loggers", value: "disk,mcp" },
                {
                    envVar: "MDB_MCP_MONITORING_SERVER_FEATURES",
                    property: "monitoringServerFeatures",
                    value: "process-metrics",
                },
            ] as const;

            for (const { envVar, property, value } of testCases) {
                it(`should map ${envVar} to ${property}`, () => {
                    setVariable(envVar, value);
                    const { parsed: actual } = parseUserConfig({ args: [] });
                    expect(actual?.[property]).toEqual(value.split(","));
                });
            }
        });

        it("works with custom prefixes through parserOptions", () => {
            setVariable("CUSTOM_MCP_DISABLED_TOOLS", "find,export");
            // Ensure our own ENV doesn't affect it
            setVariable("MDB_MCP_DISABLED_TOOLS", "explain");
            const { parsed: actual } = parseUserConfig({
                args: [],
                parserOptions: {
                    ...defaultParserOptions,
                    envPrefix: "CUSTOM_MCP_",
                },
            });
            expect(actual?.disabledTools).toEqual(["find", "export"]);
        });
    });

    describe("cli parsing", () => {
        useClearEnvironment("MDB_MCP_");

        it("accepts process-metrics as a monitoring server feature", () => {
            const { parsed, error } = parseUserConfig({
                args: ["--monitoringServerFeatures", "process-metrics"],
            });

            expect(error).toBeUndefined();
            expect(parsed?.monitoringServerFeatures).toEqual(["process-metrics"]);
        });

        it("warns when --connectionScope is used (deprecated option)", () => {
            const { warnings } = parseUserConfig({ args: ["--connectionScope", "global"] });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("--connectionScope");
            expect(warnings[0]).toContain("deprecated");
            expect(warnings[0]).toContain("sessionless");
            expect(warnings[0]).toContain("Atlas-Managed MCP server");
        });

        it("warns when MDB_MCP_CONNECTION_SCOPE env var is set (deprecated option)", () => {
            const { setVariable, clearVariables } = createEnvironment();
            setVariable("MDB_MCP_CONNECTION_SCOPE", "global");
            try {
                const { warnings } = parseUserConfig({ args: [] });
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toContain("deprecated");
            } finally {
                clearVariables();
            }
        });

        it.each([["--connectionString", "mongodb://localhost"], ["--connectionString=mongodb://localhost"]])(
            "warns when the deprecated %s flag is used",
            (...args) => {
                const { warnings } = parseUserConfig({ args });
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toContain("--connectionString argument is deprecated");
            }
        );

        it.each([
            ["--connectionStrings", JSON.stringify({ analytics: "mongodb://localhost" })],
            [`--connectionStrings=${JSON.stringify({ analytics: "mongodb://localhost" })}`],
        ])("rejects connectionStrings as a command line argument (%s)", (...args) => {
            const { parsed, error } = parseUserConfig({ args });
            expect(parsed).toBeUndefined();
            expect(error).toContain("--connectionStrings option is not supported as a command line argument");
            expect(error).toContain("MDB_MCP_CONNECTION_STRINGS");
            expect(error).not.toContain("analytics");
        });

        it("does not warn for connectionScope when it is not set", () => {
            const { warnings } = parseUserConfig({ args: [] });
            expect(warnings).toHaveLength(0);
        });

        it("warns when --maxTimeMS is used (deprecated option) and maps it to timeoutMs", () => {
            const { warnings, parsed } = parseUserConfig({ args: ["--maxTimeMS", "30000"] });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("--maxTimeMS");
            expect(warnings[0]).toContain("deprecated");
            expect(warnings[0]).toContain("--timeoutMs");
            expect(parsed?.timeoutMs).toBe(30000);
        });

        it("warns when MDB_MCP_MAX_TIME_M_S env var is set (deprecated option)", () => {
            const { setVariable, clearVariables } = createEnvironment();
            setVariable("MDB_MCP_MAX_TIME_M_S", "15000");
            try {
                const { warnings, parsed } = parseUserConfig({ args: [] });
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toContain("deprecated");
                expect(parsed?.timeoutMs).toBe(15000);
            } finally {
                clearVariables();
            }
        });

        it("does not warn when timeoutMs is used", () => {
            const { warnings, parsed } = parseUserConfig({ args: ["--timeoutMs", "30000"] });
            expect(warnings).toHaveLength(0);
            expect(parsed?.timeoutMs).toBe(30000);
        });

        describe("readPreference and writeConcern", () => {
            it("leaves both unset by default", () => {
                const { parsed } = parseUserConfig({ args: [] });
                expect(parsed?.readPreference).toBeUndefined();
                expect(parsed?.writeConcern).toBeUndefined();
            });

            it("parses them from the command line", () => {
                const { parsed, error } = parseUserConfig({
                    args: ["--readPreference", "primary", "--writeConcern", "majority"],
                });
                expect(error).toBeUndefined();
                expect(parsed?.readPreference).toBe("primary");
                expect(parsed?.writeConcern).toBe("majority");
            });

            it("parses a numeric writeConcern", () => {
                const { parsed, error } = parseUserConfig({ args: ["--writeConcern", "2"] });
                expect(error).toBeUndefined();
                expect(parsed?.writeConcern).toBe(2);
            });

            it("parses them from environment variables", () => {
                const { setVariable, clearVariables } = createEnvironment();
                setVariable("MDB_MCP_READ_PREFERENCE", "nearest");
                setVariable("MDB_MCP_WRITE_CONCERN", "1");
                try {
                    const { parsed, error } = parseUserConfig({ args: [] });
                    expect(error).toBeUndefined();
                    expect(parsed?.readPreference).toBe("nearest");
                    expect(parsed?.writeConcern).toBe(1);
                } finally {
                    clearVariables();
                }
            });

            it("rejects an unknown readPreference", () => {
                const { parsed, error } = parseUserConfig({ args: ["--readPreference", "fastest"] });
                expect(parsed).toBeUndefined();
                expect(error).toContain("readPreference");
            });

            it("rejects an invalid writeConcern", () => {
                const { parsed, error } = parseUserConfig({ args: ["--writeConcern", "most"] });
                expect(parsed).toBeUndefined();
                expect(error).toContain("writeConcern");
            });

            it("rejects an unacknowledged writeConcern from the command line", () => {
                const { parsed, error } = parseUserConfig({ args: ["--writeConcern", "0"] });
                expect(parsed).toBeUndefined();
                expect(error).toContain("writeConcern");
            });

            it("rejects an unacknowledged writeConcern from an environment variable", () => {
                const { setVariable, clearVariables } = createEnvironment();
                setVariable("MDB_MCP_WRITE_CONCERN", "0");
                try {
                    const { parsed, error } = parseUserConfig({ args: [] });
                    expect(parsed).toBeUndefined();
                    expect(error).toContain("writeConcern");
                } finally {
                    clearVariables();
                }
            });

            it("rejects an unacknowledged numeric writeConcern", () => {
                const result = UserConfigSchema.shape.writeConcern.safeParse(0);
                expect(result.success).toBe(false);
            });

            it("accepts a positive numeric writeConcern", () => {
                const result = UserConfigSchema.shape.writeConcern.safeParse(3);
                expect(result.success && result.data).toBe(3);
            });
        });

        it("warns when --queryCountMaxTimeMsCap is used (deprecated option) and maps it to queryCountTimeoutMs", () => {
            const { warnings, parsed } = parseUserConfig({ args: ["--queryCountMaxTimeMsCap", "5000"] });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("--queryCountMaxTimeMsCap");
            expect(warnings[0]).toContain("deprecated");
            expect(warnings[0]).toContain("--queryCountTimeoutMs");
            expect(parsed?.queryCountTimeoutMs).toBe(5000);
        });

        it("warns when --aggregationCountMaxTimeMsCap is used (deprecated option) and maps it to aggregationCountTimeoutMs", () => {
            const { warnings, parsed } = parseUserConfig({ args: ["--aggregationCountMaxTimeMsCap", "5000"] });
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain("--aggregationCountMaxTimeMsCap");
            expect(warnings[0]).toContain("deprecated");
            expect(warnings[0]).toContain("--aggregationCountTimeoutMs");
            expect(parsed?.aggregationCountTimeoutMs).toBe(5000);
        });

        it("does not warn when the count timeout options are used", () => {
            const { warnings, parsed } = parseUserConfig({
                args: ["--queryCountTimeoutMs", "5000", "--aggregationCountTimeoutMs", "6000"],
            });
            expect(warnings).toHaveLength(0);
            expect(parsed?.queryCountTimeoutMs).toBe(5000);
            expect(parsed?.aggregationCountTimeoutMs).toBe(6000);
        });

        it("should not try to parse a multiple-host urls", () => {
            const { parsed: actual } = parseUserConfig({
                args: ["--connectionString", "mongodb://user:password@host1,host2,host3/"],
            });

            expect(actual?.connectionString).toEqual("mongodb://user:password@host1,host2,host3/");
        });

        it("positional connection specifier gets accounted for even without other connection sources", () => {
            // Note that neither connectionString argument nor env variable is
            // provided.
            const { parsed: actual } = parseUserConfig({
                args: ["mongodb://host1:27017"],
            });
            expect(actual?.connectionString).toEqual("mongodb://host1:27017/?directConnection=true");
            expect(actual?.connectionStrings).toEqual({
                preconfigured: "mongodb://host1:27017/?directConnection=true",
            });
        });

        describe("string use cases", () => {
            const testCases = [
                {
                    cli: ["--apiBaseUrl", "http://some-url.com"],
                    expected: { apiBaseUrl: "http://some-url.com" },
                },
                {
                    cli: ["--apiClientId", "OmgSoIdYeah"],
                    expected: { apiClientId: "OmgSoIdYeah" },
                },
                {
                    cli: ["--apiClientSecret", "OmgSoSecretYeah"],
                    expected: { apiClientSecret: "OmgSoSecretYeah" },
                },
                {
                    cli: ["--connectionString", "mongodb://localhost"],
                    expected: {
                        connectionString: "mongodb://localhost",
                        connectionStrings: { preconfigured: "mongodb://localhost" },
                    },
                },
                {
                    cli: ["--httpHost", "mongodb://localhost"],
                    expected: { httpHost: "mongodb://localhost" },
                },
                {
                    cli: ["--httpPort", "8080"],
                    expected: { httpPort: 8080 },
                },
                {
                    cli: ["--httpBodyLimit", "52428800"],
                    expected: { httpBodyLimit: 50 * 1024 * 1024 },
                },
                {
                    cli: ["--logPath", "/var/"],
                    expected: { logPath: "/var/" },
                },
                {
                    cli: ["--atlasTemporaryDatabaseUserLifetimeMs", "12345"],
                    expected: { atlasTemporaryDatabaseUserLifetimeMs: 12345 },
                },
                {
                    cli: ["--telemetry", "enabled"],
                    expected: { telemetry: "enabled" },
                },
                {
                    cli: ["--transport", "stdio"],
                    expected: { transport: "stdio" },
                },
                {
                    cli: ["--apiVersion", "1"],
                    expected: { apiVersion: "1" },
                },
                {
                    cli: ["--authenticationDatabase", "admin"],
                    expected: { authenticationDatabase: "admin" },
                },
                {
                    cli: ["--authenticationMechanism", "PLAIN"],
                    expected: { authenticationMechanism: "PLAIN" },
                },
                {
                    cli: ["--browser", "firefox"],
                    expected: { browser: "firefox" },
                },
                {
                    cli: ["--db", "test"],
                    expected: { db: "test" },
                },
                {
                    cli: ["--gssapiServiceName", "SERVICE"],
                    expected: { gssapiServiceName: "SERVICE" },
                },
                {
                    cli: ["--host", "localhost"],
                    expected: { host: "localhost" },
                },
                {
                    cli: ["--oidcFlows", "device"],
                    expected: { oidcFlows: "device" },
                },
                {
                    cli: ["--oidcRedirectUri", "https://oidc"],
                    expected: { oidcRedirectUri: "https://oidc", oidcRedirectUrl: "https://oidc" },
                },
                {
                    cli: ["--oidcRedirectUrl", "https://oidc"],
                    expected: { oidcRedirectUrl: "https://oidc", oidcRedirectUri: "https://oidc" },
                },
                {
                    cli: ["--password", "123456"],
                    expected: { password: "123456", p: "123456" },
                },
                {
                    cli: ["-p", "123456"],
                    expected: { password: "123456", p: "123456" },
                },
                {
                    cli: ["--port", "27017"],
                    expected: { port: "27017" },
                },
                {
                    cli: ["--sslCAFile", "/var/file"],
                    expected: { tlsCAFile: "/var/file" },
                },
                {
                    cli: ["--sslCRLFile", "/var/file"],
                    expected: { tlsCRLFile: "/var/file" },
                },
                {
                    cli: ["--sslCertificateSelector", "pem=pom"],
                    expected: { tlsCertificateSelector: "pem=pom" },
                },
                {
                    cli: ["--sslDisabledProtocols", "tls1"],
                    expected: { tlsDisabledProtocols: "tls1" },
                },
                {
                    cli: ["--sslPEMKeyFile", "/var/pem"],
                    expected: { tlsCertificateKeyFile: "/var/pem" },
                },
                {
                    cli: ["--sslPEMKeyPassword", "654321"],
                    expected: { tlsCertificateKeyFilePassword: "654321" },
                },
                {
                    cli: ["--sspiHostnameCanonicalization", "true"],
                    expected: { sspiHostnameCanonicalization: "true" },
                },
                {
                    cli: ["--sspiRealmOverride", "OVER9000!"],
                    expected: { sspiRealmOverride: "OVER9000!" },
                },
                {
                    cli: ["--tlsCAFile", "/var/file"],
                    expected: { tlsCAFile: "/var/file" },
                },
                {
                    cli: ["--tlsCRLFile", "/var/file"],
                    expected: { tlsCRLFile: "/var/file" },
                },
                {
                    cli: ["--tlsCertificateKeyFile", "/var/file"],
                    expected: { tlsCertificateKeyFile: "/var/file" },
                },
                {
                    cli: ["--tlsCertificateKeyFilePassword", "4242"],
                    expected: { tlsCertificateKeyFilePassword: "4242" },
                },
                {
                    cli: ["--tlsCertificateSelector", "pom=pum"],
                    expected: { tlsCertificateSelector: "pom=pum" },
                },
                {
                    cli: ["--tlsDisabledProtocols", "tls1"],
                    expected: { tlsDisabledProtocols: "tls1" },
                },
                {
                    cli: ["--username", "admin"],
                    expected: { username: "admin", u: "admin" },
                },
                {
                    cli: ["-u", "admin"],
                    expected: { username: "admin", u: "admin" },
                },
            ] as { cli: string[]; expected: Partial<UserConfig> }[];

            for (const { cli, expected } of testCases) {
                it(`should parse '${cli.join(" ")}' to ${JSON.stringify(expected)}`, () => {
                    const { parsed, error } = parseUserConfig({
                        args: cli,
                    });
                    expect(error).toBeUndefined();
                    expect(parsed).toStrictEqual({
                        ...UserConfigSchema.parse({}),
                        ...expected,
                    });
                });
            }
        });

        describe("object fields", () => {
            const testCases = [
                {
                    cli: ["--httpHeaders", '{"fieldA": "3", "fieldB": "4"}'],
                    expected: { httpHeaders: { fieldA: "3", fieldB: "4" } },
                },
                {
                    cli: ["--httpHeaders.fieldA", "3", "--httpHeaders.fieldB", "4"],
                    expected: { httpHeaders: { fieldA: "3", fieldB: "4" } },
                },
            ] as { cli: string[]; expected: Partial<UserConfig> }[];
            for (const { cli, expected } of testCases) {
                it(`should parse '${cli.join(" ")}' to ${JSON.stringify(expected)}`, () => {
                    const { parsed } = parseUserConfig({
                        args: cli,
                    });
                    expect(parsed?.httpHeaders).toStrictEqual(expected.httpHeaders);
                });
            }

            it("cannot mix --httpHeaders and --httpHeaders.fieldX", () => {
                expect(
                    parseUserConfig({
                        args: ["--httpHeaders", '{"fieldA": "3", "fieldB": "4"}', "--httpHeaders.fieldA", "5"],
                    })
                ).toStrictEqual({
                    error: "Invalid configuration for the following fields:\nhttpHeaders - Invalid input: expected object, received array",
                    warnings: [],
                    parsed: undefined,
                });
            });
        });

        describe("boolean use cases", () => {
            const testCases = [
                {
                    cli: ["--apiDeprecationErrors"],
                    expected: { apiDeprecationErrors: true },
                },
                {
                    cli: ["--apiStrict"],
                    expected: { apiStrict: true },
                },
                {
                    cli: ["--help"],
                    expected: { help: true },
                },
                {
                    cli: ["--indexCheck"],
                    expected: { indexCheck: true },
                },
                {
                    cli: ["--ipv6"],
                    expected: { ipv6: true },
                },

                {
                    cli: ["--oidcIdTokenAsAccessToken"],
                    expected: { oidcIdTokenAsAccessToken: true },
                },
                {
                    cli: ["--oidcNoNonce"],
                    expected: { oidcNoNonce: true },
                },
                {
                    cli: ["--oidcTrustedEndpoint"],
                    expected: { oidcTrustedEndpoint: true },
                },
                {
                    cli: ["--readOnly"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--retryWrites"],
                    expected: { retryWrites: true },
                },
                {
                    cli: ["--ssl"],
                    expected: { tls: true },
                },
                {
                    cli: ["--sslAllowInvalidCertificates"],
                    expected: { tlsAllowInvalidCertificates: true },
                },
                {
                    cli: ["--sslAllowInvalidHostnames"],
                    expected: { tlsAllowInvalidHostnames: true },
                },
                {
                    cli: ["--tlsFIPSMode"],
                    expected: { tlsFIPSMode: true },
                },
                {
                    cli: ["--tls"],
                    expected: { tls: true },
                },
                {
                    cli: ["--tlsAllowInvalidCertificates"],
                    expected: { tlsAllowInvalidCertificates: true },
                },
                {
                    cli: ["--tlsAllowInvalidHostnames"],
                    expected: { tlsAllowInvalidHostnames: true },
                },
                {
                    cli: ["--tlsFIPSMode"],
                    expected: { tlsFIPSMode: true },
                },
                {
                    cli: ["--version"],
                    expected: { version: true },
                },
                {
                    cli: ["--readOnly"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "false"],
                    expected: { readOnly: false },
                },
                {
                    cli: ["--readOnly", "FALSE"],
                    // This is yargs-parser default
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "0"],
                    // This is yargs-parser default
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "1"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "true"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "yes"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", "no"],
                    expected: { readOnly: true },
                },
                {
                    cli: ["--readOnly", ""],
                    expected: { readOnly: true },
                },
            ] as { cli: string[]; expected: Partial<UserConfig> }[];

            for (const { cli, expected } of testCases) {
                it(`should parse '${cli.join(" ")}' to ${JSON.stringify(expected)}`, () => {
                    const { parsed: actual } = parseUserConfig({
                        args: cli,
                    });
                    for (const [key, value] of Object.entries(expected)) {
                        expect(actual?.[key as keyof UserConfig]).toBe(value);
                    }
                });
            }
        });

        describe("array use cases", () => {
            const testCases = [
                {
                    cli: ["--disabledTools", "some,tool"],
                    expected: { disabledTools: ["some", "tool"] },
                },
                {
                    cli: ["--loggers", "disk,mcp"],
                    expected: { loggers: ["disk", "mcp"] },
                },
            ] as { cli: string[]; expected: Partial<UserConfig> }[];

            for (const { cli, expected } of testCases) {
                it(`should parse '${cli.join(" ")}' to ${JSON.stringify(expected)}`, () => {
                    const { parsed: actual } = parseUserConfig({
                        args: cli,
                    });
                    for (const [key, value] of Object.entries(expected)) {
                        expect(actual?.[key as keyof UserConfig]).toEqual(value);
                    }
                });
            }
        });
    });

    describe("loading a config file", () => {
        useClearEnvironment("MDB_MCP_");

        describe("through env variable MDB_MCP_CONFIG", () => {
            const { setVariable, clearVariables } = createEnvironment();
            afterEach(() => {
                clearVariables();
            });

            it("should load a valid config file without troubles", () => {
                setVariable("MDB_MCP_CONFIG", CONFIG_FIXTURES.VALID);
                const { warnings, error, parsed } = parseUserConfig({ args: [] });
                expect(warnings).toHaveLength(0);
                expect(error).toBeUndefined();

                expect(parsed?.connectionString).toBe("mongodb://valid-json-localhost:1000");
                expect(parsed?.loggers).toStrictEqual(["stderr"]);
            });

            it("should load named connection strings from a config file as an object", () => {
                setVariable("MDB_MCP_CONFIG", CONFIG_FIXTURES.NAMED_CONNECTIONS);
                const { error, parsed } = parseUserConfig({ args: [] });
                expect(error).toBeUndefined();
                expect(parsed?.connectionStrings).toEqual({
                    analytics: "mongodb://analytics-localhost:1000",
                    orders: "mongodb://orders-localhost:1000",
                });
            });

            it("should attempt loading config file with wrong value and exit", () => {
                setVariable("MDB_MCP_CONFIG", CONFIG_FIXTURES.WITH_INVALID_VALUE);
                const { warnings, error, parsed } = parseUserConfig({ args: [] });
                expect(warnings).toHaveLength(0);
                expect(error).toEqual(expect.stringContaining("loggers - Duplicate loggers found in config"));
                expect(parsed).toBeUndefined();
            });
        });

        describe("through cli argument --config", () => {
            it("should load a valid config file without troubles", () => {
                const { warnings, error, parsed } = parseUserConfig({ args: ["--config", CONFIG_FIXTURES.VALID] });
                expect(warnings).toHaveLength(0);
                expect(error).toBeUndefined();

                expect(parsed?.connectionString).toBe("mongodb://valid-json-localhost:1000");
                expect(parsed?.loggers).toStrictEqual(["stderr"]);
            });

            it("should attempt loading config file with wrong value and exit", () => {
                const { warnings, error, parsed } = parseUserConfig({
                    args: ["--config", CONFIG_FIXTURES.WITH_INVALID_VALUE],
                });
                expect(warnings).toHaveLength(0);
                expect(error).toEqual(expect.stringContaining("loggers - Duplicate loggers found in config"));
                expect(parsed).toBeUndefined();
            });
        });
    });

    describe("precedence rules", () => {
        useClearEnvironment("MDB_MCP_");
        const { setVariable, clearVariables } = createEnvironment();

        afterEach(() => {
            clearVariables();
        });

        it("positional argument takes precedence over all", () => {
            setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://crazyhost1");
            const { parsed: actual } = parseUserConfig({
                args: [
                    "mongodb://crazyhost2",
                    "--config",
                    CONFIG_FIXTURES.VALID,
                    "--connectionString",
                    "mongodb://localhost",
                ],
            });
            expect(actual?.connectionString).toBe("mongodb://crazyhost2/?directConnection=true");
        });

        it("any cli argument takes precedence over env vars, config and defaults", () => {
            setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://dummyhost");
            const { parsed } = parseUserConfig({
                args: ["--config", CONFIG_FIXTURES.VALID, "--connectionString", "mongodb://host-from-cli"],
            });
            expect(parsed?.connectionString).toBe("mongodb://host-from-cli");
        });

        it("any env var takes precedence over config and defaults", () => {
            setVariable("MDB_MCP_CONNECTION_STRING", "mongodb://dummyhost");
            const { parsed } = parseUserConfig({ args: ["--config", CONFIG_FIXTURES.VALID] });
            expect(parsed?.connectionString).toBe("mongodb://dummyhost");
        });

        it("config file takes precedence over defaults", () => {
            const { parsed } = parseUserConfig({ args: ["--config", CONFIG_FIXTURES.VALID] });
            expect(parsed?.connectionString).toBe("mongodb://valid-json-localhost:1000");
        });
    });

    describe("consolidation", () => {
        it("positional argument for url has precedence over --connectionString", () => {
            const { parsed: actual } = parseUserConfig({
                args: ["mongodb://localhost", "--connectionString", "mongodb://toRemoveHost"],
            });
            // the shell specifies directConnection=true and serverSelectionTimeoutMS=2000 by default
            expect(actual?.connectionString).toBe(
                "mongodb://localhost/?directConnection=true&serverSelectionTimeoutMS=2000"
            );
        });

        it("positional argument is always considered", () => {
            const { parsed: actual } = parseUserConfig({
                args: ["mongodb://localhost"],
            });
            // the shell specifies directConnection=true and serverSelectionTimeoutMS=2000 by default
            expect(actual?.connectionString).toBe(
                "mongodb://localhost/?directConnection=true&serverSelectionTimeoutMS=2000"
            );
        });
    });

    describe("validation", () => {
        describe("transport", () => {
            it("should support http", () => {
                const { parsed: actual } = parseUserConfig({
                    args: ["--transport", "http"],
                });
                expect(actual?.transport).toEqual("http");
            });

            it("should support stdio", () => {
                const { parsed: actual } = parseUserConfig({
                    args: ["--transport", "stdio"],
                });
                expect(actual?.transport).toEqual("stdio");
            });

            it("should not support sse", () => {
                const { error } = parseUserConfig({
                    args: ["--transport", "sse"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        'Invalid configuration for the following fields:\ntransport - Invalid option: expected one of "stdio"|"http"'
                    )
                );
            });

            it("should not support arbitrary values", () => {
                const value = Math.random() + "transport";
                const { error } = parseUserConfig({
                    args: ["--transport", value],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        'Invalid configuration for the following fields:\ntransport - Invalid option: expected one of "stdio"|"http"'
                    )
                );
            });
        });

        describe("telemetrySource", () => {
            const { setVariable, clearVariables } = createEnvironment();

            afterEach(() => {
                clearVariables();
            });

            it("defaults to mdbmcp", () => {
                const { parsed: actual } = parseUserConfig({ args: [] });
                expect(actual?.telemetrySource).toEqual("mdbmcp");
            });

            it("can be set with the MDB_MCP_TELEMETRY_SOURCE environment variable", () => {
                setVariable("MDB_MCP_TELEMETRY_SOURCE", "atlasmcp");
                const { parsed: actual } = parseUserConfig({ args: [] });
                expect(actual?.telemetrySource).toEqual("atlasmcp");
            });

            it("rejects an empty value", () => {
                setVariable("MDB_MCP_TELEMETRY_SOURCE", "");
                const { parsed, error } = parseUserConfig({ args: [] });
                expect(parsed).toBeUndefined();
                expect(error).toContain("telemetrySource");
            });

            it.each([["--telemetrySource", "atlasmcp"], ["--telemetrySource=atlasmcp"]])(
                "rejects telemetrySource as a command line argument (%s)",
                (...args) => {
                    const { parsed, error } = parseUserConfig({ args });
                    expect(parsed).toBeUndefined();
                    expect(error).toContain("--telemetrySource option is not supported as a command line argument");
                    expect(error).toContain("MDB_MCP_TELEMETRY_SOURCE");
                }
            );
        });

        describe("telemetry", () => {
            it("can be enabled", () => {
                const { parsed: actual } = parseUserConfig({
                    args: ["--telemetry", "enabled"],
                });
                expect(actual?.telemetry).toEqual("enabled");
            });

            it("can be disabled", () => {
                const { parsed: actual } = parseUserConfig({
                    args: ["--telemetry", "disabled"],
                });
                expect(actual?.telemetry).toEqual("disabled");
            });

            it("should not support the boolean true value", () => {
                const { error } = parseUserConfig({
                    args: ["--telemetry", "true"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        'Invalid configuration for the following fields:\ntelemetry - Invalid option: expected one of "enabled"|"disabled"'
                    )
                );
            });

            it("should not support the boolean false value", () => {
                const { error } = parseUserConfig({
                    args: ["--telemetry", "false"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        'Invalid configuration for the following fields:\ntelemetry - Invalid option: expected one of "enabled"|"disabled"'
                    )
                );
            });

            it("should not support arbitrary values", () => {
                const value = Math.random() + "telemetry";
                const { error } = parseUserConfig({
                    args: ["--telemetry", value],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        'Invalid configuration for the following fields:\ntelemetry - Invalid option: expected one of "enabled"|"disabled"'
                    )
                );
            });
        });

        describe("httpPort", () => {
            it("must be above 0", () => {
                const { error } = parseUserConfig({
                    args: ["--httpPort", "-1"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        "Invalid configuration for the following fields:\nhttpPort - Invalid httpPort: must be at least 0"
                    )
                );
            });

            it("must be below 65535 (OS limit)", () => {
                const { error } = parseUserConfig({
                    args: ["--httpPort", "89527345"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        "Invalid configuration for the following fields:\nhttpPort - Invalid httpPort: must be at most 65535"
                    )
                );
            });

            it("should not support non numeric values", () => {
                const { error } = parseUserConfig({
                    args: ["--httpPort", "portAventura"],
                });
                expect(error).toEqual(
                    expect.stringContaining(
                        "Invalid configuration for the following fields:\nhttpPort - Invalid input: expected number, received NaN"
                    )
                );
            });

            it("should support numeric values", () => {
                const { parsed: actual } = parseUserConfig({ args: ["--httpPort", "8888"] });
                expect(actual?.httpPort).toEqual(8888);
            });
        });

        describe("loggers", () => {
            const invalidLoggerTestCases = [
                {
                    description: "must not allow duplicates",
                    args: ["--loggers", "disk,disk,disk"],
                    expectedError:
                        "Invalid configuration for the following fields:\nloggers - Duplicate loggers found in config",
                },
            ];

            for (const { description, args, expectedError } of invalidLoggerTestCases) {
                it(description, () => {
                    const { error } = parseUserConfig({ args });
                    expect(error).toEqual(expect.stringContaining(expectedError));
                });
            }

            it("allows an empty list (no built-in sinks; e.g. when logs are forwarded to an additional logger)", () => {
                const { parsed: actual } = parseUserConfig({ args: ["--loggers", ""] });
                expect(actual?.loggers).toEqual([]);
            });

            it("allows mcp logger", () => {
                const { parsed: actual } = parseUserConfig({ args: ["--loggers", "mcp"] });
                expect(actual?.loggers).toEqual(["mcp"]);
            });

            it("allows disk logger", () => {
                const { parsed: actual } = parseUserConfig({ args: ["--loggers", "disk"] });
                expect(actual?.loggers).toEqual(["disk"]);
            });

            it("allows stderr logger", () => {
                const { parsed: actual } = parseUserConfig({ args: ["--loggers", "stderr"] });
                expect(actual?.loggers).toEqual(["stderr"]);
            });
        });
    });
});

describe("keychain management", () => {
    useClearEnvironment("MDB_MCP_");

    type TestCase = { readonly cliArg: keyof UserConfig; secretKind: Secret["kind"] };
    const testCases = [
        { cliArg: "apiClientId", secretKind: "user" },
        { cliArg: "apiClientSecret", secretKind: "password" },
        /*
         * Note: These arguments were part of original test cases before
         * refactor of Config but because now we use yargs-parser to strictly
         * parse the config and do not allow unknown arguments to creep into the
         * final results, these arguments never end up in the config. It is
         * because we have the mongosh OPTIONS copied over from the repo and the
         * copied object does not contain these as parse targets.
         *
         * TODO: Whenever we finish importing OPTIONS from mongosh these test
         * cases should be good to be enabled again.
         */
        // { cliArg: "awsAccessKeyId", secretKind: "password" },
        // { cliArg: "awsIamSessionToken", secretKind: "password" },
        // { cliArg: "awsSecretAccessKey", secretKind: "password" },
        // { cliArg: "awsSessionToken", secretKind: "password" },
        { cliArg: "password", secretKind: "password" },
        { cliArg: "tlsCAFile", secretKind: "url" },
        { cliArg: "tlsCRLFile", secretKind: "url" },
        { cliArg: "tlsCertificateKeyFile", secretKind: "url" },
        { cliArg: "tlsCertificateKeyFilePassword", secretKind: "password" },
        { cliArg: "username", secretKind: "user" },
    ] as TestCase[];

    for (const { cliArg, secretKind } of testCases) {
        it(`should register ${cliArg} as a secret of kind ${secretKind} in the root keychain`, () => {
            const { parsed } = parseUserConfig({ args: [`--${cliArg}`, cliArg] });
            const keychain = createKeychainFromConfig({ config: parsed ?? {} });
            expect(keychain.redact(cliArg)).toBe(`<${secretKind}>`);
        });
    }

    // connectionStrings takes a JSON object rather than a plain string; it is covered separately below.
    const secretsFromSchema = Object.keys(UserConfigSchema.shape).filter((key) => {
        const meta = getConfigMeta(key as keyof UserConfig);
        return meta?.isSecret === true && key !== "connectionStrings";
    });

    it("should register every connectionStrings value as a secret in the root keychain", () => {
        const { setVariable, clearVariables } = createEnvironment();
        setVariable("MDB_MCP_CONNECTION_STRINGS", JSON.stringify({ first: "secret-uri-1", second: "secret-uri-2" }));
        const { parsed } = parseUserConfig({ args: [] });
        clearVariables();
        expect(parsed?.connectionStrings).toEqual({ first: "secret-uri-1", second: "secret-uri-2" });
        const keychain = createKeychainFromConfig({ config: parsed ?? {} });

        expect(keychain.redact("secret-uri-1 secret-uri-2")).toBe("<mongodb uri> <mongodb uri>");
        // The names are labels, not secrets.
        expect(keychain.redact("first")).toBe("first");
    });

    for (const secretKey of secretsFromSchema) {
        it(`should register ${secretKey} as a secret in the root keychain`, () => {
            const { parsed } = parseUserConfig({ args: [`--${secretKey}`, secretKey] });
            const keychain = createKeychainFromConfig({ config: parsed ?? {} });

            expect(keychain.redact(secretKey)).toMatch(/^<[a-z ]+>$/);
        });
    }
});

describe("custom override logic functions", () => {
    describe("onlyLowerThanBaseValueOverride", () => {
        it("should allow override to a lower value", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            const result = customLogic(100, 50);
            expect(result).toBe(50);
        });

        it("should reject override to a higher value", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic(100, 150)).toThrow("Can only set to a value lower than the base value");
        });

        it("should reject override to equal value", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic(100, 100)).toThrow("Can only set to a value lower than the base value");
        });

        it("should reject override to zero", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic(100, 0)).toThrow("Can only set to a positive value");
        });

        it("should reject override to a negative value", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic(100, -1)).toThrow("Can only set to a positive value");
        });

        it("should throw error if base value is not a number", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic("not a number", 50)).toThrow("Unsupported type for base value for override");
        });

        it("should throw error if new value is not a number", () => {
            const customLogic = onlyLowerThanBaseValueOverride();
            expect(() => customLogic(100, "not a number")).toThrow("Unsupported type for new value for override");
        });
    });

    describe("onlySubsetOfBaseValueOverride", () => {
        it("should allow override to a subset", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            const result = customLogic(["a", "b", "c"], ["a", "b"]);
            expect(result).toEqual(["a", "b"]);
        });

        it("should allow override to an empty array", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            const result = customLogic(["a", "b", "c"], []);
            expect(result).toEqual([]);
        });

        it("should allow override with same array", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            const result = customLogic(["a", "b"], ["a", "b"]);
            expect(result).toEqual(["a", "b"]);
        });

        it("should reject override to a superset", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            expect(() => customLogic(["a", "b"], ["a", "b", "c"])).toThrow(
                "Can only override to a subset of the base value"
            );
        });

        it("should reject override with items not in base value", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            expect(() => customLogic(["a", "b"], ["c"])).toThrow("Can only override to a subset of the base value");
        });

        it("should reject override when base is empty and new is not", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            expect(() => customLogic([], ["a"])).toThrow("Can only override to a subset of the base value");
        });

        it("should allow override when both arrays are empty", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            const result = customLogic([], []);
            expect(result).toEqual([]);
        });

        it("should throw error if base value is not an array", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            expect(() => customLogic("not an array", ["a"])).toThrow("Unsupported type for base value for override");
        });

        it("should throw error if new value is not an array", () => {
            const customLogic = onlySubsetOfBaseValueOverride();
            expect(() => customLogic(["a", "b"], "not an array")).toThrow(
                "Unsupported type for new value for override"
            );
        });
    });
});
