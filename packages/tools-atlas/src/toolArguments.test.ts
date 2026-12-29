import { describe, it, expect } from "vitest";
import { z } from "zod";
import type { ITelemetry, ICompositeLogger } from "@mongodb-js/mcp-types";
import type { ApiClient } from "@mongodb-js/mcp-atlas-api-client";
import { Keychain } from "@mongodb-js/mcp-core";
import { MockMetrics, createMockElicitation } from "@mongodb-js/mcp-test-utils";
import { UIRegistry } from "@mongodb-js/mcp-ui";
import { AtlasTools } from "./index.js";
import type { AtlasToolServer } from "./atlasTool.js";

/**
 * Guards the names of the arguments that identify WHICH Atlas organization, project or cluster a tool
 * call acts on (MCP-579).
 *
 * Why this matters: hosts that embed these tools may inspect a tool call's arguments by NAME (for
 * example `orgId` and `projectId`) to decide whether the call is allowed. A tool that spells one of
 * them differently (for example `organizationId`) would not be recognised by such a host. These tests
 * keep the names the same across all Atlas tools.
 *
 * When one of these tests fails, do not just edit the lists below: renaming a tool argument changes
 * what clients and embedding hosts see, so check with the maintainers first.
 */

/** The only spellings these identifiers may use in a tool's arguments. */
const CANONICAL_ARGS = ["orgId", "projectId", "clusterId"] as const;
type CanonicalArg = (typeof CANONICAL_ARGS)[number];

/** Lower-cased, separator-free spellings that are aliases of a canonical argument. */
const ALIASES: Record<string, CanonicalArg> = {
    orgid: "orgId",
    organizationid: "orgId",
    organisationid: "orgId",
    groupid: "projectId", // the Atlas Admin API calls a project a "group"
    projectid: "projectId",
    clusterid: "clusterId",
};

/** Words that make an identifier-shaped argument an organization / project / cluster identifier. */
const SCOPE_WORDS = new Set(["org", "organization", "organisation", "group", "project", "cluster"]);

/**
 * Identifier-shaped argument names that are intentionally NOT canonical, as `"<tool>.<argument>"`.
 * Keep this empty unless there is a written reason, and say who confirmed it.
 */
const ALLOWED_EXCEPTIONS = new Set<string>();

/**
 * Scope arguments that are intentionally OPTIONAL. A host that decides access from `orgId` / `projectId`
 * has nothing to look at when a call omits them, so every optional scope argument deserves a deliberate
 * decision. Adding to this list needs maintainer review.
 */
const OPTIONAL_SCOPE_ARGS = ["atlas-list-clusters.projectId", "atlas-list-projects.orgId"];

/** Tools with no `orgId` and no `projectId` at all, so they are not scoped to any organization or project. */
const UNSCOPED_TOOLS = ["atlas-get-regions", "atlas-list-orgs"];

/** Splits `targetProjectID`, `cluster_id` or `orgId` into lower-cased words. */
function words(name: string): string[] {
    return (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map((word) => word.toLowerCase());
}

/** Returns one message per argument name that is not allowed, or an empty list. */
function findArgumentNamingViolations(toolName: string, argNames: string[]): string[] {
    const violations: string[] = [];
    for (const name of argNames) {
        if ((CANONICAL_ARGS as readonly string[]).includes(name) || ALLOWED_EXCEPTIONS.has(`${toolName}.${name}`)) {
            continue;
        }

        const alias = ALIASES[name.toLowerCase().replace(/[_-]/g, "")];
        if (alias) {
            violations.push(`${toolName}: argument "${name}" must be spelled "${alias}"`);
            continue;
        }

        const parts = words(name);
        const looksLikeIdentifier = ["id", "ids"].includes(parts[parts.length - 1] ?? "");
        if (looksLikeIdentifier && parts.some((part) => SCOPE_WORDS.has(part))) {
            violations.push(
                `${toolName}: argument "${name}" looks like an organization, project or cluster identifier. ` +
                    `Use ${CANONICAL_ARGS.join(" / ")}, or add "${toolName}.${name}" to ALLOWED_EXCEPTIONS with a reason`
            );
        }
    }
    return violations;
}

describe("findArgumentNamingViolations", () => {
    it.each([
        ["organizationId", "orgId"],
        ["organisationId", "orgId"],
        ["org_id", "orgId"],
        ["orgID", "orgId"],
        ["groupId", "projectId"],
        ["group_id", "projectId"],
        ["project_id", "projectId"],
        ["projectID", "projectId"],
        ["cluster_id", "clusterId"],
        ["clusterID", "clusterId"],
    ])("rejects the alias %s and says to use %s", (alias, canonical) => {
        const violations = findArgumentNamingViolations("some-tool", [alias]);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain(`"${alias}" must be spelled "${canonical}"`);
    });

    it.each(["targetClusterId", "targetProjectId", "organizationIds", "parentGroupID"])(
        "rejects the unknown identifier-shaped name %s",
        (name) => {
            expect(findArgumentNamingViolations("some-tool", [name])).toHaveLength(1);
        }
    );

    it.each([
        "orgId",
        "projectId",
        "clusterId",
        "projectName",
        "clusterName",
        "clusterNames",
        "clusters",
        "clusterType",
        "projection",
        "deploymentName",
        "workspaceName",
        "processId",
        "connectionId",
        "limit",
    ])("accepts %s", (name) => {
        expect(findArgumentNamingViolations("some-tool", [name])).toEqual([]);
    });

    it("reports every offending argument of a tool", () => {
        const violations = findArgumentNamingViolations("some-tool", ["organizationId", "projectId", "groupId"]);

        expect(violations).toHaveLength(2);
    });

    it("lets a documented exception through for that tool only", () => {
        ALLOWED_EXCEPTIONS.add("some-tool.parentClusterId");
        try {
            expect(findArgumentNamingViolations("some-tool", ["parentClusterId"])).toEqual([]);
            expect(findArgumentNamingViolations("other-tool", ["parentClusterId"])).toHaveLength(1);
        } finally {
            ALLOWED_EXCEPTIONS.delete("some-tool.parentClusterId");
        }
    });
});

/**
 * Builds every Atlas tool with a minimal server. Tool constructors only read `config` and store the
 * services, and `argsShape()` is static, so no Atlas API, credentials or network is involved.
 */
function createAtlasToolsForTesting(): {
    name: string;
    shape: ReturnType<InstanceType<(typeof AtlasTools)[number]>["argsShape"]>;
}[] {
    const server = {
        config: { disabledTools: [], confirmationRequiredTools: [], previewFeatures: [] },
        logger: { info() {}, debug() {}, warning() {}, error() {} } as unknown as ICompositeLogger,
        apiClient: {} as unknown as ApiClient,
        keychain: new Keychain(),
        telemetry: { isTelemetryEnabled: () => false, emitEvents() {} } as unknown as ITelemetry,
        elicitation: createMockElicitation(),
        metrics: new MockMetrics(),
        uiRegistry: new UIRegistry(),
    } as unknown as AtlasToolServer;

    return AtlasTools.map((ToolClass) => ({
        name: ToolClass.toolName,
        shape: new ToolClass({ server }).argsShape(),
    }));
}

describe("Atlas tool arguments", () => {
    const tools = createAtlasToolsForTesting();
    const toolNames = tools.map((tool) => tool.name);

    it("covers the Atlas tools (the guard must not pass vacuously)", () => {
        expect(tools.length).toBeGreaterThan(20);
        expect(toolNames).toContain("atlas-create-project");
        expect(toolNames).toContain("atlas-list-projects");
        expect(toolNames).toContain("atlas-list-clusters");
    });

    describe("naming of organization, project and cluster identifiers", () => {
        it.each(tools.map((tool) => [tool.name, Object.keys(tool.shape)] as const))(
            "%s uses the standard argument names",
            (name, argNames) => {
                expect(findArgumentNamingViolations(name, [...argNames])).toEqual([]);
            }
        );

        it("atlas-create-project takes orgId, not organizationId", () => {
            const argNames = Object.keys(tools.find((tool) => tool.name === "atlas-create-project")?.shape ?? {});

            expect(argNames).toContain("orgId");
            expect(argNames).not.toContain("organizationId");
        });
    });

    describe("format of orgId and projectId", () => {
        const validId = "507f1f77bcf86cd799439011";

        it.each(
            tools.flatMap((tool) =>
                (["orgId", "projectId"] as const)
                    .filter((arg) => arg in tool.shape)
                    .map((arg) => [tool.name, arg, tool.shape[arg]] as const)
            )
        )("%s.%s accepts an ObjectId and rejects an empty value", (_name, _arg, schema) => {
            expect(schema && z.safeParse(schema, validId).success).toBe(true);
            expect(schema && z.safeParse(schema, "").success).toBe(false);
        });
    });

    describe("scope arguments that embedding hosts may rely on", () => {
        it("only the known tools make orgId / projectId optional", () => {
            const optional = tools.flatMap((tool) =>
                (["orgId", "projectId"] as const)
                    .filter((arg) => {
                        const schema = tool.shape[arg];
                        return schema !== undefined && z.safeParse(schema, undefined).success;
                    })
                    .map((arg) => `${tool.name}.${arg}`)
            );

            expect(optional.sort()).toEqual([...OPTIONAL_SCOPE_ARGS].sort());
        });

        it("only the known tools take neither orgId nor projectId", () => {
            const unscoped = tools
                .filter((tool) => !("orgId" in tool.shape) && !("projectId" in tool.shape))
                .map((tool) => tool.name);

            expect(unscoped.sort()).toEqual([...UNSCOPED_TOOLS].sort());
        });
    });
});
