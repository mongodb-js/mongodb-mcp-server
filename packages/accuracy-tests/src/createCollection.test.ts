import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import { Matcher } from "./sdk/matcher.js";
import type { ExpectedToolCall } from "./sdk/accuracyResultStorage/resultStorage.js";

describeAccuracyTests([
    {
        prompt: "Create a new namespace 'mflix.documentaries'",
        expectedToolCalls: [
            {
                toolName: "create-collection",
                parameters: {
                    database: "mflix",
                    collection: "documentaries",
                },
            },
        ],
    },
    {
        prompt: "Create a new collection villains in comics database",
        expectedToolCalls: [
            {
                toolName: "create-collection",
                parameters: {
                    database: "comics",
                    collection: "villains",
                },
            },
        ],
    },
    {
        prompt: "If and only if, the namespace 'mflix.documentaries' does not exist, then create it",
        expectedToolCalls: [
            {
                toolName: "list-databases",
                parameters: {},
                optional: true,
            },
            {
                toolName: "list-collections",
                parameters: {
                    database: "mflix",
                },
            },
            {
                toolName: "create-collection",
                parameters: {
                    database: "mflix",
                    collection: "documentaries",
                },
            },
        ],
    },

    // ---- Views: create-collection with viewOn / pipeline / collation ----
    // Case 2 says "using viewOn and pipeline" (taken from the MCP-622 ticket), which names the
    // parameters, so it is easier than the prompts that never say "view".
    {
        prompt: "Create a view called active_users in the app database on the users collection that only shows users whose status is active",
        expectedToolCalls: [
            ...lookups("app"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "app",
                    collection: "active_users",
                    viewOn: "users",
                    pipeline: [{ $match: { status: "active" } }],
                },
            },
        ],
    },
    {
        prompt: "In mflix, create a view named recent_movies over movies that only includes movies released after 2010, using viewOn and pipeline",
        expectedToolCalls: [
            ...lookups("mflix"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "mflix",
                    collection: "recent_movies",
                    viewOn: "movies",
                    pipeline: Matcher.anyValue,
                },
            },
        ],
    },
    {
        prompt: "Create a view products_ci on shop.products with an empty pipeline and a case-insensitive English collation",
        expectedToolCalls: [
            ...lookups("shop"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "shop",
                    collection: "products_ci",
                    viewOn: "products",
                    pipeline: Matcher.anyOf(Matcher.undefined, Matcher.value([])),
                    collation: {
                        locale: "en",
                        strength: Matcher.anyOf(
                            Matcher.number((n) => n === 1),
                            Matcher.number((n) => n === 2)
                        ),
                    },
                },
            },
        ],
    },
    {
        prompt: "In the store database, create a view called searchable_products on products that adds a field fullText concatenating name and description, then create a vector search index on that view for the fullText field",
        expectedToolCalls: [
            ...lookups("store"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "store",
                    collection: "searchable_products",
                    viewOn: "products",
                    pipeline: Matcher.anyValue,
                },
            },
            {
                toolName: "create-index",
                parameters: {
                    database: "store",
                    collection: "searchable_products",
                    name: Matcher.anyOf(Matcher.undefined, Matcher.string()),
                    definition: Matcher.anyValue,
                },
            },
        ],
    },
    // Prompts that never say "view".
    {
        prompt: 'In the sales database, make a read-only filtered copy of orders that only shows the shipped ones (status is "shipped"), without duplicating any data. Call it shipped_orders.',
        expectedToolCalls: [
            ...lookups("sales"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "sales",
                    collection: "shipped_orders",
                    viewOn: "orders",
                    pipeline: Matcher.anyValue,
                },
            },
        ],
    },
    {
        prompt: "In shop, I want a virtual collection named cheap_products over products that only exposes items priced under 20. It should be a saved query, not a stored copy.",
        expectedToolCalls: [
            ...lookups("shop"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "shop",
                    collection: "cheap_products",
                    viewOn: "products",
                    pipeline: Matcher.anyValue,
                },
            },
        ],
    },
    {
        prompt: "In hr, give me a named, always-up-to-date projection of employees called employees_public that hides the salary field. Don't copy the data.",
        expectedToolCalls: [
            ...lookups("hr"),
            {
                toolName: "create-collection",
                parameters: {
                    database: "hr",
                    collection: "employees_public",
                    viewOn: "employees",
                    pipeline: Matcher.anyValue,
                },
            },
        ],
    },
    // Negative: a plain collection is wanted, so viewOn must not be added.
    {
        prompt: "In the sales database, create an empty collection named orders_archive. I'll insert documents into it later.",
        expectedToolCalls: [
            ...lookups("sales"),
            { toolName: "create-collection", parameters: { database: "sales", collection: "orders_archive" } },
        ],
    },
]);

function lookups(database: string): ExpectedToolCall[] {
    return [
        { toolName: "list-databases", parameters: {}, optional: true },
        { toolName: "list-collections", parameters: { database }, optional: true },
    ];
}
