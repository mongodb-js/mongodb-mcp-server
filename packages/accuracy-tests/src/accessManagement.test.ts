import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { Matcher } from "./sdk/matcher.js";

const PROJECT_ID = "9123a4b056c7d890e1f2a3f4";
const USERNAME = "app-user";
const ROLE_NAME = "orders-reader";

const text = (value: string): (() => CallToolResult) => {
    return () => ({ content: [{ type: "text", text: value }] });
};

const mockListProjects = {
    "atlas-list-projects": text(JSON.stringify([{ name: "MyProject", id: PROJECT_ID }])),
};

const optionalListProjects = [
    {
        toolName: "atlas-list-projects",
        parameters: { limit: Matcher.anyValue, pageNum: Matcher.anyValue },
        optional: true as const,
    },
];

const optionalAdminAuthDatabase = Matcher.anyOf(Matcher.undefined, Matcher.value("admin"));

const mockListDbUsers = text(
    JSON.stringify({
        users: [
            {
                username: USERNAME,
                authDatabase: "admin",
                roles: [{ roleName: "read", databaseName: "orders" }],
                scopes: [],
            },
        ],
        totalCount: 1,
    })
);

const mockListCustomRoles = text(
    JSON.stringify({
        roles: [
            {
                roleName: ROLE_NAME,
                privileges: [{ action: "FIND", db: "orders" }],
                inheritedRoles: [],
            },
        ],
    })
);

describeAccuracyTests([
    {
        prompt: `Give database user ${USERNAME} in project ${PROJECT_ID} readWrite on the inventory database, in addition to the roles it already has`,
        mockedTools: {
            ...mockListProjects,
            "atlas-list-db-users": mockListDbUsers,
            "atlas-update-db-user": text(`User "${USERNAME}" updated in project ${PROJECT_ID} (roles).`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-list-db-users",
                parameters: { projectId: PROJECT_ID },
            },
            {
                toolName: "atlas-update-db-user",
                parameters: {
                    projectId: PROJECT_ID,
                    username: USERNAME,
                    authDatabase: optionalAdminAuthDatabase,
                    roles: [
                        { roleName: "read", databaseName: "orders", collectionName: Matcher.undefined },
                        { roleName: "readWrite", databaseName: "inventory", collectionName: Matcher.undefined },
                    ],
                },
            },
        ],
    },
    {
        prompt: `Rotate the password of database user ${USERNAME} in project ${PROJECT_ID}`,
        mockedTools: {
            ...mockListProjects,
            "atlas-update-db-user": text(
                `User "${USERNAME}" updated in project ${PROJECT_ID} (password) with new password: \`generated\`.`
            ),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-update-db-user",
                parameters: {
                    projectId: PROJECT_ID,
                    username: USERNAME,
                    authDatabase: optionalAdminAuthDatabase,
                    rotatePassword: true,
                },
            },
        ],
    },
    {
        prompt: `Remove database user ${USERNAME} from project ${PROJECT_ID}`,
        mockedTools: {
            ...mockListProjects,
            "atlas-delete-db-user": text(`User "${USERNAME}" deleted from project ${PROJECT_ID}.`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-delete-db-user",
                parameters: { projectId: PROJECT_ID, username: USERNAME, authDatabase: optionalAdminAuthDatabase },
            },
        ],
    },
    {
        prompt: `Remove 203.0.113.7 and 198.51.100.0/24 from the IP access list of project ${PROJECT_ID}`,
        mockedTools: {
            ...mockListProjects,
            "atlas-delete-access-list": text(`Removed 2 of 2 access list entries from project ${PROJECT_ID}.`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-delete-access-list",
                parameters: {
                    projectId: PROJECT_ID,
                    ipAddresses: ["203.0.113.7"],
                    cidrBlocks: ["198.51.100.0/24"],
                },
            },
        ],
    },
    {
        prompt: `What custom database roles exist in project ${PROJECT_ID}?`,
        mockedTools: {
            ...mockListProjects,
            "atlas-list-custom-db-roles": mockListCustomRoles,
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-list-custom-db-roles",
                parameters: { projectId: PROJECT_ID },
            },
        ],
    },
    {
        prompt: `Create a custom database role called ${ROLE_NAME} in project ${PROJECT_ID} that can only run find on the orders collection of the shop database`,
        mockedTools: {
            ...mockListProjects,
            "atlas-create-custom-db-role": text(`Custom role "${ROLE_NAME}" created in project ${PROJECT_ID}.`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-create-custom-db-role",
                parameters: {
                    projectId: PROJECT_ID,
                    roleName: ROLE_NAME,
                    privileges: [{ action: "FIND", db: "shop", collection: "orders", cluster: Matcher.undefined }],
                    inheritedRoles: Matcher.anyOf(Matcher.undefined, Matcher.value([])),
                },
            },
        ],
    },
    {
        prompt: `Make the custom role ${ROLE_NAME} in project ${PROJECT_ID} also inherit the built-in read role on the analytics database, keeping its privileges as they are`,
        mockedTools: {
            ...mockListProjects,
            "atlas-list-custom-db-roles": mockListCustomRoles,
            "atlas-update-custom-db-role": text(`Custom role "${ROLE_NAME}" updated in project ${PROJECT_ID}.`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-list-custom-db-roles",
                parameters: { projectId: PROJECT_ID },
                optional: true,
            },
            {
                toolName: "atlas-update-custom-db-role",
                parameters: {
                    projectId: PROJECT_ID,
                    roleName: ROLE_NAME,
                    inheritedRoles: [{ role: "read", db: "analytics" }],
                },
            },
        ],
    },
    {
        prompt: `Delete the custom database role ${ROLE_NAME} from project ${PROJECT_ID}`,
        mockedTools: {
            ...mockListProjects,
            "atlas-delete-custom-db-role": text(`Custom role "${ROLE_NAME}" deleted from project ${PROJECT_ID}.`),
        },
        expectedToolCalls: [
            ...optionalListProjects,
            {
                toolName: "atlas-delete-custom-db-role",
                parameters: { projectId: PROJECT_ID, roleName: ROLE_NAME },
            },
        ],
    },
]);
