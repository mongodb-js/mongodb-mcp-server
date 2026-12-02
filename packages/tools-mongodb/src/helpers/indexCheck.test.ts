import { describe, expect, it } from "vitest";
import { usesIndex, getIndexCheckErrorMessage } from "@mongodb-js/mcp-tools-mongodb";
import type { Document } from "mongodb";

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

        describe("sharded clusters (mongos)", () => {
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

            it("should return false for SHARD_MERGE when any shard does a COLLSCAN", () => {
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

            it("should handle a sharded plan nested under an inputStage", () => {
                const explainResult: Document = {
                    queryPlanner: {
                        winningPlan: {
                            stage: "SORT_KEY_GENERATOR",
                            inputStage: { stage: "SINGLE_SHARD", shards: [{ winningPlan: ixscanPlan }] },
                        },
                    },
                };
                expect(usesIndex(explainResult)).toBe(true);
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
    });
});
