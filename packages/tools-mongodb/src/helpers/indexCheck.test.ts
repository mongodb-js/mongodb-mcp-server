import { describe, expect, it, vi } from "vitest";
import {
    checkIndexUsage,
    ErrorCodes,
    MongoDBError,
    usesIndex,
    getIndexCheckErrorMessage,
} from "@mongodb-js/mcp-tools-mongodb";
import type { Document } from "mongodb";
import type { CompositeLogger } from "@mongodb-js/mcp-core";

describe("indexCheck", () => {
    describe("usesIndex", () => {
        it("should return true for IXSCAN", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "IXSCAN",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for COUNT_SCAN", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "COUNT_SCAN",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for IDHACK", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "IDHACK",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for EXPRESS_IXSCAN (MongoDB 8.0+)", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "EXPRESS_IXSCAN",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for EXPRESS_CLUSTERED_IXSCAN (MongoDB 8.0+)", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "EXPRESS_CLUSTERED_IXSCAN",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for EXPRESS_UPDATE (MongoDB 8.0+)", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "EXPRESS_UPDATE",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for EXPRESS_DELETE (MongoDB 8.0+)", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "EXPRESS_DELETE",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return false for COLLSCAN", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "COLLSCAN",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(false);
        });

        it("should return true for nested IXSCAN in inputStage", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "LIMIT",
                        inputStage: {
                            stage: "IXSCAN",
                        },
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return true for nested EXPRESS_IXSCAN in inputStage", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "SORT",
                        inputStage: {
                            stage: "EXPRESS_IXSCAN",
                        },
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(true);
        });

        it("should return false for unknown stage types", () => {
            const explainResult: Document = {
                queryPlanner: {
                    winningPlan: {
                        stage: "UNKNOWN_STAGE",
                    },
                },
            };
            expect(usesIndex(explainResult)).toBe(false);
        });

        it("should handle missing queryPlanner", () => {
            const explainResult: Document = {};
            expect(usesIndex(explainResult)).toBe(false);
        });

        describe("nested and wrapped index plans", () => {
            it("should return true for OR inputStages when every branch uses an index", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SUBPLAN",
                            inputStage: {
                                stage: "FETCH",
                                inputStage: {
                                    stage: "OR",
                                    inputStages: [{ stage: "IXSCAN" }, { stage: "IXSCAN" }],
                                },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for OR inputStages when any branch performs a COLLSCAN", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "OR",
                            inputStages: [{ stage: "IXSCAN" }, { stage: "COLLSCAN" }],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for an empty inputStages list", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "OR",
                            inputStages: [],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for inputStages that are not an array", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "OR",
                            inputStages: { stage: "IXSCAN" },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when an indexed branch is paired with an incomplete branch", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "OR",
                            inputStages: [{ stage: "IXSCAN" }, {}],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a child stage is not an object", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "FETCH",
                            inputStage: "IXSCAN",
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for a null queryPlan wrapper", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: { queryPlan: null },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when queryPlanner is not an object", () => {
                const explainResult: Document = {
                    queryPlanner: "invalid",
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for a queryPlan wrapper around an indexed stage tree", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "GROUP",
                                inputStage: {
                                    stage: "PROJECTION_COVERED",
                                    inputStage: { stage: "IXSCAN" },
                                },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for a queryPlan wrapper around a COLLSCAN", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "GROUP",
                                inputStage: { stage: "COLLSCAN" },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for DISTINCT_SCAN", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "PROJECTION_COVERED",
                            inputStage: { stage: "DISTINCT_SCAN" },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should ignore rejectedPlans when the winning plan performs a COLLSCAN", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: { stage: "COLLSCAN" },
                        rejectedPlans: [{ stage: "IXSCAN" }],
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should ignore rejectedPlans when the winning plan uses an index", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: { stage: "IXSCAN" },
                        rejectedPlans: [{ stage: "COLLSCAN" }],
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for an unknown wrapper stage with an indexed inputStage", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "FUTURE_WRAPPER_STAGE",
                            inputStage: { stage: "IXSCAN" },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false when queryPlanner has no winningPlan", () => {
                const explainResult: Document = {
                    queryPlanner: {},
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when the winning plan is not an object", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: null,
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });
        });

        describe("aggregation explain plans", () => {
            it("should return true for an unsharded stages $cursor with an indexed winning plan", () => {
                const explainResult: Document = {
                    stages: [
                        {
                            $cursor: {
                                queryPlanner: {
                                    winningPlan: {
                                        stage: "FETCH",
                                        inputStage: { stage: "IXSCAN" },
                                    },
                                },
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for an unsharded stages $cursor with a queryPlan wrapper", () => {
                const explainResult: Document = {
                    stages: [
                        {
                            $cursor: {
                                queryPlanner: {
                                    winningPlan: {
                                        queryPlan: {
                                            stage: "GROUP",
                                            inputStage: { stage: "COUNT_SCAN" },
                                        },
                                    },
                                },
                            },
                        },
                        { $project: { n: true, _id: false } },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for an unsharded stages $cursor with a COLLSCAN", () => {
                const explainResult: Document = {
                    stages: [
                        {
                            $cursor: {
                                queryPlanner: {
                                    winningPlan: { stage: "COLLSCAN" },
                                },
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for an aggregation explain without a cursor plan", () => {
                const explainResult: Document = {
                    stages: [{ $documents: [{ k: 1 }] }],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for an empty aggregation stages array", () => {
                const explainResult: Document = {
                    stages: [],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when aggregation stages are not an array", () => {
                const explainResult: Document = {
                    stages: { $cursor: {} },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for a malformed cursor stage", () => {
                const explainResult: Document = {
                    stages: [{ $cursor: {} }],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            const indexedCursor = {
                $cursor: {
                    queryPlanner: {
                        winningPlan: {
                            stage: "FETCH",
                            inputStage: { stage: "IXSCAN", indexName: "k_1" },
                        },
                    },
                },
            };
            const unindexedCursor = {
                $cursor: {
                    queryPlanner: {
                        winningPlan: { stage: "COLLSCAN" },
                    },
                },
            };

            it("should return true when $unionWith branches all use indexes", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $unionWith: {
                                coll: "other",
                                pipeline: [indexedCursor],
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false when a $unionWith branch performs a COLLSCAN", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $unionWith: {
                                coll: "other",
                                pipeline: [unindexedCursor],
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for a sharded $unionWith pipeline with indexed shard plans", () => {
                const shardPlan = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "FETCH",
                            inputStage: { stage: "IXSCAN", indexName: "k_1" },
                        },
                    },
                };
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $unionWith: {
                                coll: "items",
                                pipeline: {
                                    splitPipeline: null,
                                    shards: {
                                        shardA: shardPlan,
                                        shardB: shardPlan,
                                    },
                                },
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for a sharded $unionWith pipeline when one shard performs a COLLSCAN", () => {
                const unindexedShard = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARDING_FILTER",
                            inputStage: { stage: "COLLSCAN" },
                        },
                    },
                };
                const indexedShard = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "FETCH",
                            inputStage: { stage: "IXSCAN", indexName: "k_1" },
                        },
                    },
                };
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $unionWith: {
                                coll: "items",
                                pipeline: {
                                    splitPipeline: null,
                                    shards: {
                                        shardA: indexedShard,
                                        shardB: unindexedShard,
                                    },
                                },
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a $unionWith collection branch has no query plan", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $unionWith: { coll: "other", pipeline: [{}] },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a $unionWith value is an unexplained collection name", () => {
                const explainResult: Document = {
                    stages: [indexedCursor, { $unionWith: "other" }],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when $lookup does not include the foreign query plan", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $lookup: {
                                from: "other",
                                as: "j",
                                localField: "k",
                                foreignField: "k",
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when $graphLookup does not include the foreign query plan", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $graphLookup: {
                                from: "other",
                                startWith: "$k",
                                connectFromField: "k",
                                connectToField: "k",
                                as: "j",
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a $facet sub-pipeline contains an unexplained $lookup", () => {
                const explainResult: Document = {
                    stages: [
                        indexedCursor,
                        {
                            $facet: {
                                a: [
                                    {
                                        $lookup: {
                                            from: "other",
                                            localField: "v",
                                            foreignField: "v",
                                            as: "j",
                                        },
                                    },
                                ],
                            },
                        },
                    ],
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for a real indexed-loop join with an indexed outer plan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                foreignCollection: "probe.other",
                                strategy: "IndexedLoopJoin",
                                indexName: "k_1",
                                inputStage: {
                                    stage: "FETCH",
                                    inputStage: { stage: "IXSCAN", indexName: "k_1" },
                                },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for a real hash join on an unindexed foreign collection", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                foreignCollection: "probe.other",
                                strategy: "HashJoin",
                                inputStage: {
                                    stage: "FETCH",
                                    inputStage: { stage: "IXSCAN", indexName: "k_1" },
                                },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when an indexed-loop join has an unindexed outer plan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                strategy: "IndexedLoopJoin",
                                indexName: "k_1",
                                inputStage: { stage: "COLLSCAN" },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when EQ_LOOKUP does not report a join strategy", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                indexName: "k_1",
                                inputStage: { stage: "IXSCAN" },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when an indexed-loop join does not name an index", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                strategy: "IndexedLoopJoin",
                                inputStage: { stage: "IXSCAN" },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for an unrecognized EQ_LOOKUP strategy", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            queryPlan: {
                                stage: "EQ_LOOKUP",
                                strategy: "FutureJoin",
                                indexName: "k_1",
                                inputStage: { stage: "IXSCAN" },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });
        });

        describe("sharded find/count/update/delete plans", () => {
            const ixscanPlan = {
                stage: "LIMIT",
                inputStage: { stage: "FETCH", inputStage: { stage: "IXSCAN", indexName: "idx" } },
            };
            const collscanPlan = { stage: "COLLSCAN" };

            it("should return true for SINGLE_SHARD with an IXSCAN plan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: { stage: "SINGLE_SHARD", shards: [{ winningPlan: ixscanPlan }] },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for SINGLE_SHARD with a COLLSCAN plan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: { stage: "SINGLE_SHARD", shards: [{ winningPlan: collscanPlan }] },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for SHARD_MERGE when every shard uses an index", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [{ winningPlan: ixscanPlan }, { winningPlan: ixscanPlan }],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for SHARD_MERGE when any shard performs a COLLSCAN", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [{ winningPlan: ixscanPlan }, { winningPlan: collscanPlan }],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a sharded plan has no shards", () => {
                const explainResult: Document = {
                    queryPlanner: { winningPlan: { stage: "SINGLE_SHARD", shards: [] } },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a shard entry is missing its winning plan", () => {
                const explainResult: Document = {
                    queryPlanner: { winningPlan: { stage: "SHARD_MERGE", shards: [{}] } },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when winningPlan.shards is not an array", () => {
                const explainResult: Document = {
                    queryPlanner: { winningPlan: { stage: "SHARD_MERGE", shards: { shardA: ixscanPlan } } },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true when a shard winning plan is wrapped in queryPlan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [
                                {
                                    winningPlan: {
                                        queryPlan: {
                                            stage: "GROUP",
                                            inputStage: { stage: "IXSCAN" },
                                        },
                                    },
                                },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            // Captured from explain("queryPlanner") through mongos on a 2-shard
            // MongoDB 8.0.12 cluster and trimmed to the fields relevant to the plan shape.
            it("should return true for a real SINGLE_SHARD shard-key query", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SINGLE_SHARD",
                            shards: [
                                {
                                    shardName: "shardA",
                                    winningPlan: {
                                        stage: "FETCH",
                                        inputStage: {
                                            stage: "IXSCAN",
                                            indexName: "k_1",
                                            keyPattern: { k: 1 },
                                        },
                                    },
                                },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for a real SHARD_MERGE range query with SHARDING_FILTER", () => {
                const shardPlan = {
                    stage: "FETCH",
                    inputStage: {
                        stage: "SHARDING_FILTER",
                        inputStage: { stage: "IXSCAN", indexName: "k_1" },
                    },
                };
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [
                                { shardName: "shardA", winningPlan: shardPlan },
                                { shardName: "shardB", winningPlan: shardPlan },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for a real SHARD_MERGE unindexed query", () => {
                const shardPlan = {
                    stage: "SHARDING_FILTER",
                    inputStage: { stage: "COLLSCAN" },
                };
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [
                                { shardName: "shardA", winningPlan: shardPlan },
                                { shardName: "shardB", winningPlan: shardPlan },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return true for a real SHARD_MERGE_SORT query with per-shard LIMIT", () => {
                const shardPlan = {
                    stage: "LIMIT",
                    inputStage: {
                        stage: "FETCH",
                        inputStage: {
                            stage: "SHARDING_FILTER",
                            inputStage: { stage: "IXSCAN" },
                        },
                    },
                };
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE_SORT",
                            shards: [
                                { shardName: "shardA", winningPlan: shardPlan },
                                { shardName: "shardB", winningPlan: shardPlan },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for a real sharded COUNT_SCAN plan", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SINGLE_SHARD",
                            shards: [
                                {
                                    shardName: "shardA",
                                    winningPlan: {
                                        stage: "COUNT",
                                        inputStage: { stage: "COUNT_SCAN" },
                                    },
                                },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for a real SHARD_MERGE plan with per-shard OR inputStages", () => {
                const shardPlan = {
                    stage: "SUBPLAN",
                    inputStage: {
                        stage: "FETCH",
                        inputStage: {
                            stage: "SHARDING_FILTER",
                            inputStage: {
                                stage: "OR",
                                inputStages: [{ stage: "IXSCAN" }, { stage: "IXSCAN" }],
                            },
                        },
                    },
                };
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SHARD_MERGE",
                            shards: [
                                { shardName: "shardA", winningPlan: shardPlan },
                                { shardName: "shardB", winningPlan: shardPlan },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });
        });

        describe("sharded aggregation explain plans", () => {
            const indexedShard = {
                queryPlanner: {
                    winningPlan: {
                        stage: "FETCH",
                        inputStage: { stage: "IXSCAN", indexName: "k_1" },
                    },
                },
            };
            const unindexedShard = {
                queryPlanner: {
                    winningPlan: {
                        stage: "SHARDING_FILTER",
                        inputStage: { stage: "COLLSCAN" },
                    },
                },
            };

            it("should return true when every shard queryPlanner uses an index", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: indexedShard,
                        shardB: indexedShard,
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true for a real indexed sharded aggregation", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: indexedShard,
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true when a sharded aggregation plan uses a queryPlan wrapper", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: {
                            queryPlanner: {
                                winningPlan: {
                                    queryPlan: {
                                        stage: "GROUP",
                                        inputStage: {
                                            stage: "PROJECTION_COVERED",
                                            inputStage: { stage: "IXSCAN" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return true when a sharded aggregation plan uses stages $cursor", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: {
                            stages: [
                                {
                                    $cursor: {
                                        queryPlanner: {
                                            winningPlan: {
                                                queryPlan: {
                                                    stage: "GROUP",
                                                    inputStage: { stage: "COUNT_SCAN" },
                                                },
                                            },
                                        },
                                    },
                                },
                                { $project: { n: true, _id: false } },
                            ],
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
            });

            it("should return false for a real unindexed sharded aggregation", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: unindexedShard,
                        shardB: unindexedShard,
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            // Synthetic mixed-shard fixture combining captured indexed and unindexed shard shapes.
            it("should return false when one shard uses an index and another performs a COLLSCAN", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: indexedShard,
                        shardB: unindexedShard,
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false for an empty shards map", () => {
                const explainResult: Document = {
                    shards: {},
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when a shard entry lacks a plan", () => {
                const explainResult: Document = {
                    shards: {
                        shardA: indexedShard,
                        shardB: {},
                    },
                };
                expect(usesIndex(explainResult)).toBe(false);
            });

            it("should return false when the top-level shards value is malformed", () => {
                const explainResult: Document = {
                    shards: "shardA",
                };
                expect(usesIndex(explainResult)).toBe(false);
            });
        });
    });

    describe("getIndexCheckErrorMessage", () => {
        it("should generate appropriate error message", () => {
            const message = getIndexCheckErrorMessage({
                database: "testdb",
                collection: "testcoll",
                operation: "find",
            });
            expect(message).toContain("Index check failed");
            expect(message).toContain("testdb.testcoll");
            expect(message).toContain("find operation");
            expect(message).toContain("collection scan (COLLSCAN)");
            expect(message).toContain("MDB_MCP_INDEX_CHECK");
        });

        it("should not claim COLLSCAN when the explain plan is indeterminate", () => {
            const message = getIndexCheckErrorMessage({
                database: "testdb",
                collection: "testcoll",
                operation: "find",
                reason: "indeterminate",
                detail: "the explain result does not include queryPlanner, shards, or stages",
            });
            expect(message).toContain("could not be verified to use an index");
            expect(message).toContain("the explain result does not include queryPlanner, shards, or stages");
            expect(message).toContain("The operation was not executed");
            expect(message).not.toContain("collection scan (COLLSCAN)");
            expect(message).toContain("MDB_MCP_INDEX_CHECK");
        });
    });

    describe("checkIndexUsage", () => {
        const mockLogger = {
            debug: vi.fn(),
            info: vi.fn(),
            warning: vi.fn(),
            error: vi.fn(),
        } as unknown as CompositeLogger;

        async function captureError(promise: Promise<void>): Promise<unknown> {
            try {
                await promise;
                return undefined;
            } catch (error) {
                return error;
            }
        }

        it("should allow a query when the explain plan proves every branch uses an index", async () => {
            await expect(
                checkIndexUsage({
                    database: "testdb",
                    collection: "testcoll",
                    operation: "find",
                    explainCallback: () =>
                        Promise.resolve({
                            queryPlanner: {
                                winningPlan: {
                                    stage: "OR",
                                    inputStages: [{ stage: "IXSCAN" }, { stage: "IXSCAN" }],
                                },
                            },
                        }),
                    logger: mockLogger,
                })
            ).resolves.toBeUndefined();
        });

        it("should reject a proven COLLSCAN with the existing error code and message", async () => {
            const error = await captureError(
                checkIndexUsage({
                    database: "testdb",
                    collection: "testcoll",
                    operation: "find",
                    explainCallback: () =>
                        Promise.resolve({
                            queryPlanner: { winningPlan: { stage: "COLLSCAN" } },
                        }),
                    logger: mockLogger,
                })
            );

            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.ForbiddenCollscan);
            expect((error as MongoDBError).message).toContain("collection scan (COLLSCAN)");
        });

        it("should reject incomplete plan evidence without claiming a COLLSCAN", async () => {
            const error = await captureError(
                checkIndexUsage({
                    database: "testdb",
                    collection: "testcoll",
                    operation: "find",
                    explainCallback: () =>
                        Promise.resolve({
                            queryPlanner: { winningPlan: { stage: "UNKNOWN_STAGE" } },
                        }),
                    logger: mockLogger,
                })
            );

            expect(error).toBeInstanceOf(MongoDBError);
            expect((error as MongoDBError).code).toBe(ErrorCodes.ForbiddenCollscan);
            expect((error as MongoDBError).message).toContain("could not be verified to use an index");
            expect((error as MongoDBError).message).not.toContain("collection scan (COLLSCAN)");
        });

        it("should preserve fail-open behavior when explain itself fails", async () => {
            const warning = vi.fn();
            const logger = {
                debug: vi.fn(),
                info: vi.fn(),
                warning,
                error: vi.fn(),
            } as unknown as CompositeLogger;

            await expect(
                checkIndexUsage({
                    database: "testdb",
                    collection: "testcoll",
                    operation: "find",
                    explainCallback: () => Promise.reject(new Error("not authorized")),
                    logger,
                })
            ).resolves.toBeUndefined();
            expect(warning).toHaveBeenCalledOnce();
        });
    });
});
