import { describeAccuracyTests } from "./sdk/describeAccuracyTests.js";
import { Matcher } from "./sdk/matcher.js";

describeAccuracyTests([
    {
        prompt: "Create a view called active_users in the app database on the users collection that only shows users whose status is active",
        expectedToolCalls: [
            {
                toolName: "list-databases",
                parameters: {},
                optional: true,
            },
            {
                toolName: "list-collections",
                parameters: { database: "app" },
                optional: true,
            },
            {
                toolName: "create-view",
                parameters: {
                    database: "app",
                    view: "active_users",
                    viewOn: "users",
                    // The filter is unambiguous, so the pipeline is matched exactly.
                    pipeline: [{ $match: { status: "active" } }],
                },
            },
        ],
    },
    {
        // Phrasing taken from the ticket: guards against the model reaching for create-collection.
        prompt: "In mflix, create a view named recent_movies over movies that only includes movies released after 2010, using viewOn and pipeline",
        expectedToolCalls: [
            {
                toolName: "create-view",
                parameters: {
                    database: "mflix",
                    view: "recent_movies",
                    viewOn: "movies",
                    pipeline: Matcher.anyValue,
                },
            },
        ],
    },
    {
        prompt: "Create a view products_ci on shop.products with an empty pipeline and a case-insensitive English collation",
        expectedToolCalls: [
            {
                toolName: "create-view",
                parameters: {
                    database: "shop",
                    view: "products_ci",
                    viewOn: "products",
                    pipeline: [],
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
            {
                toolName: "create-view",
                parameters: {
                    database: "store",
                    view: "searchable_products",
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
]);
