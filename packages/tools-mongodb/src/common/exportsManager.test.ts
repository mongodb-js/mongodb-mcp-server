import path from "path";
import fs from "fs/promises";
import { Readable, Transform } from "stream";
import type { FindCursor } from "mongodb";
import { Long } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportsManagerOptions } from "@mongodb-js/mcp-tools-mongodb";
import { ensureExtension, isExportExpired, ExportsManager } from "@mongodb-js/mcp-tools-mongodb";
import type { AvailableExport, ExportsRegistry } from "@mongodb-js/mcp-tools-mongodb";
import { sleep } from "@mongodb-js/mcp-test-utils";

const DEFAULT_EXPORT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_EXPORT_CLEANUP_INTERVAL_MS = 2 * 60 * 1000;
import type { EJSONOptions } from "bson";
import { EJSON, ObjectId } from "bson";
import { CompositeLogger } from "@mongodb-js/mcp-core";

const logger = new CompositeLogger();
const exportsPath = path.join(process.cwd(), "tmp", "exports-manager-tests", `exports-${Date.now()}`);
const exportsManagerConfig: Omit<ExportsManagerOptions, "exportsDirectoryPath"> = {
    exportsPath,
    exportTimeoutMs: DEFAULT_EXPORT_TIMEOUT_MS,
    exportCleanupIntervalMs: DEFAULT_EXPORT_CLEANUP_INTERVAL_MS,
} as const;

function getExportNameAndPath({
    uniqueExportsId = new ObjectId().toString(),
    uniqueFileId = new ObjectId().toString(),
}:
    | {
          uniqueExportsId?: string;
          uniqueFileId?: string;
      }
    | undefined = {}): {
    sessionExportsPath: string;
    exportName: string;
    exportPath: string;
    exportURI: string;
    uniqueExportsId: string;
} {
    const exportName = `${uniqueFileId}.json`;
    // This is the exports directory for a session.
    const sessionExportsPath = path.join(exportsPath, uniqueExportsId);
    const exportPath = path.join(sessionExportsPath, exportName);
    return {
        sessionExportsPath,
        exportName,
        exportPath,
        exportURI: `exported-data://${exportName}`,
        uniqueExportsId,
    };
}

function createDummyFindCursor(
    dataArray: unknown[],
    beforeEachChunk?: (chunkIndex: number) => void | Promise<void>
): { cursor: FindCursor; cursorCloseNotification: Promise<void> } {
    let index = 0;
    const readable = new Readable({
        objectMode: true,
        read(): void {
            void (async (): Promise<void> => {
                try {
                    await beforeEachChunk?.(index);
                    if (index < dataArray.length) {
                        this.push(dataArray[index++]);
                    } else {
                        this.push(null);
                    }
                } catch (error) {
                    this.destroy(error as Error);
                }
            })();
        },
    });

    let notifyClose: () => Promise<void>;
    const cursorCloseNotification = new Promise<void>((resolve) => {
        notifyClose = async (): Promise<void> => {
            await sleep(10);
            resolve();
        };
    });
    readable.once("close", () => void notifyClose?.());

    return {
        cursor: {
            stream() {
                return readable;
            },
            close() {
                return Promise.resolve(readable.destroy());
            },
        } as unknown as FindCursor,
        cursorCloseNotification,
    };
}

function createDummyFindCursorWithDelay(
    dataArray: unknown[],
    delayMs: number
): { cursor: FindCursor; cursorCloseNotification: Promise<void> } {
    return createDummyFindCursor(dataArray, () => sleep(delayMs));
}

async function fileExists(filePath: string): Promise<boolean> {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

function timeoutPromise(timeoutMS: number, context: string): Promise<never> {
    return new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`${context} - Timed out!`)), timeoutMS);
    });
}

async function waitUntilThereIsAnExportAvailable(manager: ExportsManager): Promise<AvailableExport[]> {
    return await vi.waitFor(() => {
        const exports = manager.availableExports;
        expect(exports.length).toBeGreaterThan(0);

        return exports;
    });
}

/**
 * The removal of a partial export happens on the pipeline's error path, which
 * completes independently of the cursor being closed, so poll until the export
 * is both unregistered and erased from disk. */
async function waitUntilExportIsRemoved(
    manager: ExportsManager,
    exportName: string,
    exportPath: string
): Promise<void> {
    await vi.waitFor(
        async () => {
            await expect(() => manager.readExport(exportName)).rejects.toThrow(
                "Requested export has either expired or does not exist."
            );
            expect(await fileExists(exportPath)).toEqual(false);
        },
        { timeout: 10_000, interval: 10 }
    );
}

async function getExportAvailableNotifier(
    expectedExportURI: string,
    manager: ExportsManager,
    timeoutMS = 10_000
): Promise<string> {
    const exportAvailablePromise = new Promise<string>((resolve) => {
        manager.on("export-available", (exportURI) => {
            if (expectedExportURI === exportURI) {
                resolve(exportURI);
            }
        });
    });
    return await Promise.race([
        timeoutPromise(timeoutMS, `Waiting for export-available - ${expectedExportURI}`),
        exportAvailablePromise,
    ]);
}

describe("ExportsManager unit test", () => {
    let manager: ExportsManager;
    let managerClosedPromise: Promise<void>;

    beforeEach(async () => {
        await fs.mkdir(exportsManagerConfig.exportsPath, { recursive: true });
        manager = ExportsManager.init({ options: exportsManagerConfig, logger });

        let notifyManagerClosed: () => void;
        managerClosedPromise = new Promise((resolve): void => {
            notifyManagerClosed = resolve;
        });
        manager.once("closed", (): void => {
            notifyManagerClosed();
        });
    });

    afterEach(async () => {
        await manager?.close();
        await managerClosedPromise;
        await fs.rm(exportsManagerConfig.exportsPath, { recursive: true, force: true });
    });

    describe("#availableExport", () => {
        it("should throw if the manager is shutting down", () => {
            void manager.close();
            expect(() => manager.availableExports).toThrow("ExportsManager is shutting down.");
        });

        it("should list only the exports that are in ready state", async () => {
            // This export will finish in at-least 1 second
            const { exportName: exportName1, uniqueExportsId } = getExportNameAndPath();
            await manager.createJSONExport({
                input: createDummyFindCursorWithDelay([{ name: "Test1" }], 1000).cursor,
                exportName: exportName1,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });

            // This export will finish way sooner than the first one
            const { exportName: exportName2, exportURI } = getExportNameAndPath({ uniqueExportsId });
            const secondExportNotifier = getExportAvailableNotifier(exportURI, manager);
            const { cursor } = createDummyFindCursor([{ name: "Test1" }]);
            await manager.createJSONExport({
                input: cursor,
                exportName: exportName2,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });

            await secondExportNotifier;
            expect(manager.availableExports).toHaveLength(1);
            expect(manager.availableExports[0]?.exportName).toEqual(exportName2);
        });
    });

    describe("#readExport", () => {
        it("should throw if the manager is shutting down", async () => {
            void manager.close();
            await expect(() => manager.readExport("name")).rejects.toThrow("ExportsManager is shutting down.");
        });

        it("should notify the user if resource is still being generated", async () => {
            const { exportName } = getExportNameAndPath();
            const { cursor } = createDummyFindCursorWithDelay([{ name: "Test1" }], 200);
            // create only provides a readable handle but does not guarantee
            // that resource is available for read
            await manager.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });

            try {
                await manager.readExport(exportName);
                throw new Error("Should have failed.");
            } catch (err: unknown) {
                expect(String(err)).toEqual("Error: Requested export is still being generated. Try again later.");
            }
        });

        it("should return the resource content if the resource is ready to be consumed", async () => {
            const { exportName, exportURI } = getExportNameAndPath();
            const { cursor } = createDummyFindCursor([]);
            const exportAvailableNotifier = getExportAvailableNotifier(exportURI, manager);
            await manager.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });
            await exportAvailableNotifier;
            const { content, docsTransformed } = await manager.readExport(exportName);
            expect(content).toEqual("[]");
            expect(docsTransformed).toEqual(0);
        });

        it("should handle encoded name", async () => {
            const { exportName, exportURI } = getExportNameAndPath({ uniqueFileId: "1FOO 2BAR" });
            const { cursor } = createDummyFindCursor([]);
            const exportAvailableNotifier = getExportAvailableNotifier(encodeURI(exportURI), manager);
            await manager.createJSONExport({
                input: cursor,
                exportName: encodeURIComponent(exportName),
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });
            await exportAvailableNotifier;
            const { content, docsTransformed } = await manager.readExport(encodeURIComponent(exportName));
            expect(content).toEqual("[]");
            expect(docsTransformed).toEqual(0);
        });
    });

    describe("#createJSONExport", () => {
        let cursor: FindCursor;
        let cursorCloseNotification: Promise<void>;
        let exportName: string;
        let exportURI: string;
        beforeEach(() => {
            void cursor?.close();
            ({ cursor, cursorCloseNotification } = createDummyFindCursor([
                {
                    name: "foo",
                    longNumber: Long.fromNumber(12),
                },
                {
                    name: "bar",
                    longNumber: Long.fromNumber(123456),
                },
            ]));
            ({ exportName, exportURI } = getExportNameAndPath());
        });

        it("should throw if the manager is shutting down", async () => {
            const { cursor } = createDummyFindCursor([]);
            void manager.close();
            await expect(() =>
                manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "relaxed",
                })
            ).rejects.toThrow();
        });

        it("should throw if the same name export is requested more than once", async () => {
            await manager.createJSONExport({
                input: createDummyFindCursor([{ name: 1 }, { name: 2 }]).cursor,
                exportName,
                exportTitle: "Export title 1",
                jsonExportFormat: "relaxed",
            });
            await expect(() =>
                manager.createJSONExport({
                    input: createDummyFindCursor([{ name: 1 }, { name: 2 }]).cursor,
                    exportName,
                    exportTitle: "Export title 2",
                    jsonExportFormat: "relaxed",
                })
            ).rejects.toThrow("Export with same name is either already available or being generated");
        });

        describe("when cursor is empty", () => {
            it("should create an empty export", async () => {
                const { cursor, cursorCloseNotification } = createDummyFindCursor([]);

                const emitSpy = vi.spyOn(manager, "emit");
                await manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "relaxed",
                });
                await cursorCloseNotification;

                // Updates available export
                // this is async code so we should wait and retry
                const availableExports = await waitUntilThereIsAnExportAvailable(manager);
                expect(availableExports).toHaveLength(1);
                expect(availableExports).toContainEqual(
                    expect.objectContaining({
                        exportName,
                        exportURI,
                    })
                );

                // Emit event
                expect(emitSpy).toHaveBeenCalledWith("export-available", exportURI);

                // Exports relaxed json
                const jsonData = JSON.parse((await manager.readExport(exportName)).content) as unknown[];
                expect(jsonData).toEqual([]);
            });
        });

        describe.each([
            { cond: "when exportName does not contain extension", exportName: `foo.bar.${Date.now()}` },
            { cond: "when exportName contains extension", exportName: `foo.bar.${Date.now()}.json` },
        ])("$cond", ({ exportName }) => {
            it("should export relaxed json, update available exports and emit export-available event", async () => {
                const emitSpy = vi.spyOn(manager, "emit");
                await manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "relaxed",
                });
                await cursorCloseNotification;

                const expectedExportName = exportName.endsWith(".json") ? exportName : `${exportName}.json`;
                // Updates available export
                const availableExports = await waitUntilThereIsAnExportAvailable(manager);
                expect(availableExports).toHaveLength(1);
                expect(availableExports).toContainEqual(
                    expect.objectContaining({
                        exportName: expectedExportName,
                        exportURI: `exported-data://${expectedExportName}`,
                    })
                );

                // Emit event
                expect(emitSpy).toHaveBeenCalledWith("export-available", `exported-data://${expectedExportName}`);

                // Exports relaxed json
                const jsonData = JSON.parse((await manager.readExport(expectedExportName)).content) as unknown[];
                expect(jsonData).toContainEqual(expect.objectContaining({ name: "foo", longNumber: 12 }));
                expect(jsonData).toContainEqual(expect.objectContaining({ name: "bar", longNumber: 123456 }));
            });
        });

        describe.each([
            { cond: "when exportName does not contain extension", exportName: `foo.bar.${Date.now()}` },
            { cond: "when exportName contains extension", exportName: `foo.bar.${Date.now()}.json` },
        ])("$cond", ({ exportName }) => {
            it("should export canonical json, update available exports and emit export-available event", async () => {
                const emitSpy = vi.spyOn(manager, "emit");
                await manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "canonical",
                });
                await cursorCloseNotification;

                const expectedExportName = exportName.endsWith(".json") ? exportName : `${exportName}.json`;
                // Updates available export
                const availableExports = await waitUntilThereIsAnExportAvailable(manager);
                expect(availableExports).toHaveLength(1);
                expect(availableExports).toContainEqual(
                    expect.objectContaining({
                        exportName: expectedExportName,
                        exportURI: `exported-data://${expectedExportName}`,
                    })
                );

                // Emit event
                expect(emitSpy).toHaveBeenCalledWith("export-available", `exported-data://${expectedExportName}`);

                // Exports relaxed json
                const jsonData = JSON.parse((await manager.readExport(expectedExportName)).content) as unknown[];
                expect(jsonData).toContainEqual(
                    expect.objectContaining({ name: "foo", longNumber: { $numberLong: "12" } })
                );
                expect(jsonData).toContainEqual(
                    expect.objectContaining({ name: "bar", longNumber: { $numberLong: "123456" } })
                );
            });
        });

        describe("when there is an error during stream transform", () => {
            it("should remove the partial export and never make it available", async () => {
                const emitSpy = vi.spyOn(manager, "emit");
                // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
                (manager as any).docToEJSONStream = function (ejsonOptions: EJSONOptions | undefined): Transform {
                    let docsTransformed = 0;
                    return new Transform({
                        objectMode: true,
                        transform(chunk: unknown, encoding, callback): void {
                            try {
                                const doc = EJSON.stringify(chunk, undefined, undefined, ejsonOptions);
                                if (docsTransformed === 0) {
                                    this.push("[" + doc);
                                } else if (docsTransformed === 1) {
                                    throw new Error("Could not transform the chunk!");
                                } else {
                                    this.push(",\n" + doc);
                                }
                                docsTransformed++;
                                callback();
                            } catch (err) {
                                callback(err as Error);
                            }
                        },
                        flush(this: Transform, cb): void {
                            if (docsTransformed === 0) {
                                this.push("[]");
                            } else {
                                this.push("]");
                            }
                            cb();
                        },
                    });
                };
                const { exportPath } = await manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "relaxed",
                });

                // Because the export was never populated in the available exports.
                await waitUntilExportIsRemoved(manager, exportName, exportPath);
                expect(emitSpy).not.toHaveBeenCalled();
                expect(manager.availableExports).toEqual([]);
            });
        });

        describe("when there is an error on read stream", () => {
            it("should remove the partial export and never make it available", async () => {
                const emitSpy = vi.spyOn(manager, "emit");
                // A cursor that will make the read stream fail on the first chunk
                const { cursor } = createDummyFindCursor([{ name: "Test1" }], (chunkIndex) => {
                    if (chunkIndex >= 0) {
                        return Promise.reject(new Error("Connection timedout!"));
                    }
                    return Promise.resolve();
                });
                const { exportPath } = await manager.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "Some export",
                    jsonExportFormat: "relaxed",
                });

                // Because the export was never populated in the available exports.
                await waitUntilExportIsRemoved(manager, exportName, exportPath);
                expect(emitSpy).not.toHaveBeenCalled();
                expect(manager.availableExports).toEqual([]);
            });
        });
    });

    describe("#cleanupExpiredExports", () => {
        let cursor: FindCursor;
        let cursorCloseNotification: Promise<void>;
        beforeEach(() => {
            void cursor?.close();
            ({ cursor, cursorCloseNotification } = createDummyFindCursor([
                {
                    name: "foo",
                    longNumber: Long.fromNumber(12),
                },
                {
                    name: "bar",
                    longNumber: Long.fromNumber(123456),
                },
            ]));
        });

        it("should not clean up in-progress exports", async () => {
            const { exportName, uniqueExportsId } = getExportNameAndPath();
            const manager = ExportsManager.init({
                options: {
                    ...exportsManagerConfig,
                    exportTimeoutMs: 100,
                    exportCleanupIntervalMs: 50,
                },
                logger: new CompositeLogger(),
                sessionId: uniqueExportsId,
            });
            const { cursor } = createDummyFindCursorWithDelay([{ name: "Test" }], 2000);
            await manager.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });

            await expect(manager.readExport(exportName)).rejects.toThrow("still being generated");

            // After clean up interval the export should still be there
            await sleep(200);
            await expect(manager.readExport(exportName)).rejects.toThrow("still being generated");
        });

        it("should cleanup expired exports", async () => {
            const { exportName, exportPath, exportURI, uniqueExportsId } = getExportNameAndPath();
            const manager = ExportsManager.init({
                options: {
                    ...exportsManagerConfig,
                    exportTimeoutMs: 2_000,
                    exportCleanupIntervalMs: 100,
                },
                logger: new CompositeLogger(),
                sessionId: uniqueExportsId,
            });
            await manager.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });
            await cursorCloseNotification;

            await vi.waitFor(
                () => {
                    expect(manager.availableExports).toContainEqual(
                        expect.objectContaining({
                            exportName,
                            exportURI,
                        })
                    );
                },
                { timeout: 5_000, interval: 10 }
            );
            expect(await fileExists(exportPath)).toEqual(true);

            await vi.waitFor(
                async () => {
                    expect(manager.availableExports).toEqual([]);
                    expect(await fileExists(exportPath)).toEqual(false);
                },
                { timeout: 10_000, interval: 10 }
            );
        });
    });

    describe("#view", () => {
        const notFound = "Requested export has either expired or does not exist.";

        type ManagerInternals = { scopes: Map<string | undefined, unknown>; cleanupExpiredExports(): Promise<void> };
        const internals = (target: ExportsManager): ManagerInternals => target as unknown as ManagerInternals;

        function withManager(
            options: Partial<Pick<ExportsManagerOptions, "exportTimeoutMs" | "exportCleanupIntervalMs">>
        ): ExportsManager {
            return ExportsManager.init({
                options: { ...exportsManagerConfig, ...options },
                logger: new CompositeLogger(),
                sessionId: new ObjectId().toString(),
            });
        }

        async function createReady(
            registry: ExportsRegistry,
            { exportName = `${new ObjectId().toString()}.json`, docs = [{ name: "secret" }] as unknown[] } = {}
        ): Promise<AvailableExport> {
            const { cursor } = createDummyFindCursor(docs);
            const created = await registry.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });
            await vi.waitFor(
                () => expect(registry.availableExports.map((e) => e.exportName)).toContain(created.exportName),
                { timeout: 5_000, interval: 10 }
            );
            return created;
        }

        function collectExpired(target: ExportsManager): string[] {
            const expired: string[] = [];
            target.on("export-expired", (uri) => expired.push(uri));
            return expired;
        }

        it("should give a view of the unscoped exports when no scope is given", async () => {
            const unscoped = manager.view();
            const created = await createReady(unscoped);

            expect(unscoped).not.toBe(manager);
            expect(unscoped.availableExports).toEqual(manager.availableExports);
            expect((await manager.readExport(created.exportName)).content).toContain("secret");
            expect(unscoped.events).toBe(manager);
        });

        // Windows does not have POSIX file modes.
        it.skipIf(process.platform === "win32").each([{ scope: undefined }, { scope: "alice" }])(
            "should give only the current user access to the export file and its directory (scope: $scope)",
            async ({ scope }) => {
                const { exportPath } = await createReady(manager.view({ scope }));

                expect((await fs.stat(exportPath)).mode & 0o777).toBe(0o600);
                expect((await fs.stat(path.dirname(exportPath))).mode & 0o777).toBe(0o700);
            }
        );

        it("should list and read an export only from the scope that created it", async () => {
            const alice = manager.view({ scope: "alice" });
            const bob = manager.view({ scope: "bob" });
            const { exportName } = await createReady(alice);

            expect(alice.availableExports.map((e) => e.exportName)).toEqual([exportName]);
            expect((await alice.readExport(exportName)).content).toContain("secret");

            expect(bob.availableExports).toEqual([]);
            await expect(bob.readExport(exportName)).rejects.toThrow(notFound);
            await expect(bob.readExport(encodeURIComponent(exportName))).rejects.toThrow(notFound);
        });

        it("should reject another scope's export exactly like a missing one", async () => {
            const { exportName } = await createReady(manager.view({ scope: "alice" }));
            const bob = manager.view({ scope: "bob" });

            const otherScopeError = await bob.readExport(exportName).catch((error: unknown) => error);
            const missingError = await bob.readExport("missing.json").catch((error: unknown) => error);
            expect(otherScopeError).toEqual(missingError);
        });

        it("should keep unscoped and scoped exports apart", async () => {
            const unscoped = await createReady(manager.view());
            const scoped = await createReady(manager.view({ scope: "alice" }));
            const alice = manager.view({ scope: "alice" });

            expect(alice.availableExports.map((e) => e.exportName)).toEqual([scoped.exportName]);
            await expect(alice.readExport(unscoped.exportName)).rejects.toThrow(notFound);
            expect(manager.availableExports.map((e) => e.exportName)).toEqual([unscoped.exportName]);
            await expect(manager.readExport(scoped.exportName)).rejects.toThrow(notFound);
        });

        it("should not expose the scope on returned exports", async () => {
            const alice = manager.view({ scope: "alice" });
            const created = await createReady(alice);

            expect(created).not.toHaveProperty("scope");
            expect(alice.availableExports[0]).not.toHaveProperty("scope");
            expect(created.exportPath).not.toContain("alice");
        });

        it("should let two scopes use the same export name independently", async () => {
            const alice = manager.view({ scope: "alice" });
            const bob = manager.view({ scope: "bob" });
            const exportName = "shared-name.json";

            const fromAlice = await createReady(alice, { exportName, docs: [{ owner: "alice" }] });
            const fromBob = await createReady(bob, { exportName, docs: [{ owner: "bob" }] });

            expect(fromAlice.exportPath).not.toEqual(fromBob.exportPath);
            expect(await fileExists(fromAlice.exportPath)).toEqual(true);
            expect(await fileExists(fromBob.exportPath)).toEqual(true);
            expect((await alice.readExport(exportName)).content).toContain('"alice"');
            expect((await bob.readExport(exportName)).content).toContain('"bob"');
        });

        describe("should reject export names that are not a single file name", () => {
            const rejected = "Export name must be a file name without path separators.";

            async function attempt(registry: ExportsRegistry, exportName: string): Promise<void> {
                const { cursor } = createDummyFindCursor([{ name: "payload" }]);
                await expect(
                    registry.createJSONExport({
                        input: cursor,
                        exportName,
                        exportTitle: "Traversal",
                        jsonExportFormat: "relaxed",
                    })
                ).rejects.toThrow(rejected);
            }

            it("in a scope, including names that point into another scope's directory", async () => {
                const bob = manager.view({ scope: "bob" });
                const fromBob = await createReady(bob, { docs: [{ owner: "bob" }] });
                const bobDirectory = path.basename(path.dirname(fromBob.exportPath));
                const alice = manager.view({ scope: "alice" });

                await attempt(alice, `../${bobDirectory}/${fromBob.exportName}`);
                await attempt(alice, encodeURIComponent(`../${bobDirectory}/${fromBob.exportName}`));
                await attempt(alice, "..\\escape.json");
                await attempt(alice, "nested/name.json");

                expect((await bob.readExport(fromBob.exportName)).content).toContain('"bob"');
                expect(alice.availableExports).toEqual([]);
            });

            it("without a scope, including names that leave the exports directory", async () => {
                const exportsDirectory = path.dirname((await createReady(manager.view())).exportPath);

                await attempt(manager.view(), "../outside.json");
                await attempt(manager.view(), "..%2Foutside.json");

                expect(await fileExists(path.join(path.dirname(exportsDirectory), "outside.json"))).toEqual(false);
            });
        });

        it("should still reject a duplicate name within one scope", async () => {
            const alice = manager.view({ scope: "alice" });
            const { exportName } = await createReady(alice);
            const { cursor } = createDummyFindCursor([]);

            await expect(
                alice.createJSONExport({ input: cursor, exportName, exportTitle: "Again", jsonExportFormat: "relaxed" })
            ).rejects.toThrow("Export with same name is either already available or being generated");
        });

        it("should remove the scope and its directory when its only export fails, without export-expired", async () => {
            const expired = collectExpired(manager);
            const alice = manager.view({ scope: "alice" });
            const { cursor } = createDummyFindCursor([{ name: "secret" }], () => {
                throw new Error("read failed");
            });
            const created = await alice.createJSONExport({
                input: cursor,
                exportName: "failing.json",
                exportTitle: "Failing",
                jsonExportFormat: "relaxed",
            });

            await vi.waitFor(
                async () => {
                    expect(await fileExists(path.dirname(created.exportPath))).toEqual(false);
                    expect(internals(manager).scopes.has("alice")).toEqual(false);
                },
                { timeout: 5_000, interval: 10 }
            );
            expect(expired).toEqual([]);
        });

        it("should not read an expired export even before the cleanup timer runs", async () => {
            const target = withManager({ exportTimeoutMs: 200, exportCleanupIntervalMs: 60_000 });
            try {
                const alice = target.view({ scope: "alice" });
                const created = await createReady(alice);
                await sleep(300);

                await expect(alice.readExport(created.exportName)).rejects.toThrow(notFound);
                expect(alice.availableExports).toEqual([]);
                // The timer has not run yet, so the file is still there.
                expect(await fileExists(created.exportPath)).toEqual(true);
            } finally {
                await target.close();
            }
        });

        it("should remove expired scoped exports, their directory and emit export-expired once", async () => {
            const target = withManager({ exportTimeoutMs: 200, exportCleanupIntervalMs: 50 });
            try {
                const expired = collectExpired(target);
                const alice = target.view({ scope: "alice" });
                const created = await createReady(alice);

                await vi.waitFor(
                    async () => {
                        expect(await fileExists(path.dirname(created.exportPath))).toEqual(false);
                        expect(internals(target).scopes.has("alice")).toEqual(false);
                    },
                    { timeout: 5_000, interval: 10 }
                );
                await sleep(150);
                expect(expired).toEqual([created.exportURI]);
            } finally {
                await target.close();
            }
        });

        describe("when re-creating the name of an expired export", () => {
            async function expiredExport(
                target: ExportsManager
            ): Promise<{ alice: ExportsRegistry; exportName: string }> {
                const alice = target.view({ scope: "alice" });
                const { exportName } = await createReady(alice, { docs: [{ version: "old" }] });
                await sleep(1_100);
                return { alice, exportName };
            }

            /** Waits for the new export, lets any deletion of the old file run, then reports what is left. */
            async function newExportState(
                alice: ExportsRegistry,
                exportName: string
            ): Promise<{ listed: boolean; fileExists: boolean; content: string }> {
                await vi.waitFor(async () => expect((await alice.readExport(exportName)).content).toContain('"new"'), {
                    timeout: 5_000,
                    interval: 10,
                });
                await sleep(300);
                const current = alice.availableExports.find((e) => e.exportName === exportName);
                return {
                    listed: current !== undefined,
                    fileExists: current ? await fileExists(current.exportPath) : false,
                    content: (await alice.readExport(exportName)).content,
                };
            }

            const survived = { listed: true, fileExists: true, content: expect.stringContaining('"new"') as unknown };

            // Deleting the old file is slowed down, so without per-scope ordering
            // the deletion would land after the new file is opened and remove it.
            beforeEach(() => {
                const unlink = fs.unlink.bind(fs);
                vi.spyOn(fs, "unlink").mockImplementation(async (filePath) => {
                    await sleep(150);
                    return unlink(filePath);
                });
            });

            afterEach(() => {
                vi.restoreAllMocks();
            });

            async function recreate(alice: ExportsRegistry, exportName: string): Promise<void> {
                const { cursor } = createDummyFindCursor([{ version: "new" }]);
                await alice.createJSONExport({
                    input: cursor,
                    exportName,
                    exportTitle: "New",
                    jsonExportFormat: "relaxed",
                });
            }

            it("should replace it and keep the new file", async () => {
                const target = withManager({ exportTimeoutMs: 1_000, exportCleanupIntervalMs: 60_000 });
                try {
                    const expired = collectExpired(target);
                    const { alice, exportName } = await expiredExport(target);

                    await recreate(alice, exportName);
                    expect(await newExportState(alice, exportName)).toEqual(survived);
                    expect(expired).toHaveLength(1);
                } finally {
                    await target.close();
                }
            });

            it("should keep the new file when the cleanup timer runs first", async () => {
                const target = withManager({ exportTimeoutMs: 1_000, exportCleanupIntervalMs: 60_000 });
                try {
                    const { alice, exportName } = await expiredExport(target);

                    const cleanup = internals(target).cleanupExpiredExports();
                    await recreate(alice, exportName);
                    await cleanup;
                    expect(await newExportState(alice, exportName)).toEqual(survived);
                } finally {
                    await target.close();
                }
            });

            it("should keep the new file when the cleanup timer runs right after", async () => {
                const target = withManager({ exportTimeoutMs: 1_000, exportCleanupIntervalMs: 60_000 });
                try {
                    const { alice, exportName } = await expiredExport(target);

                    await recreate(alice, exportName);
                    await internals(target).cleanupExpiredExports();
                    expect(await newExportState(alice, exportName)).toEqual(survived);
                } finally {
                    await target.close();
                }
            });
        });

        describe("when closing while a file open is queued", () => {
            beforeEach(() => {
                // Keeps the scope's file queue busy, so the next export's file
                // open waits in the queue while the manager closes.
                const unlink = fs.unlink.bind(fs);
                vi.spyOn(fs, "unlink").mockImplementation(async (filePath) => {
                    await sleep(300);
                    return unlink(filePath);
                });
            });

            afterEach(() => {
                vi.restoreAllMocks();
            });

            it("should not recreate the exports directory after close", async () => {
                const target = withManager({});
                const alice = target.view({ scope: "alice", owned: true });
                await createReady(alice);
                void alice.close(); // queues a slow file deletion
                const { cursor } = createDummyFindCursor([{ name: "late" }]);
                const late = await alice.createJSONExport({
                    input: cursor,
                    exportName: "late.json",
                    exportTitle: "Late",
                    jsonExportFormat: "relaxed",
                });
                const exportsDirectory = path.dirname(path.dirname(late.exportPath));

                await target.close();
                await sleep(500);

                expect(await fileExists(exportsDirectory)).toEqual(false);
            });
        });

        describe("view close (owned scope)", () => {
            it("should remove an owned scope's ready and in-progress exports and its directory", async () => {
                const expired = collectExpired(manager);
                const alice = manager.view({ scope: "alice", owned: true });
                const ready = await createReady(alice);
                const { cursor } = createDummyFindCursorWithDelay([{ name: "a" }, { name: "b" }], 100);
                const inProgress = await alice.createJSONExport({
                    input: cursor,
                    exportName: "slow.json",
                    exportTitle: "Slow",
                    jsonExportFormat: "relaxed",
                });

                await alice.close();

                await expect(alice.readExport(ready.exportName)).rejects.toThrow(notFound);
                await expect(alice.readExport(inProgress.exportName)).rejects.toThrow(notFound);
                await vi.waitFor(
                    async () => {
                        expect(await fileExists(ready.exportPath)).toEqual(false);
                        expect(await fileExists(inProgress.exportPath)).toEqual(false);
                        expect(await fileExists(path.dirname(ready.exportPath))).toEqual(false);
                    },
                    { timeout: 5_000, interval: 10 }
                );
                // Only the export that had been announced is reported as removed.
                expect(expired).toEqual([ready.exportURI]);
                expect(internals(manager).scopes.has("alice")).toEqual(false);
            });

            it("should wait for an earlier close's file deletions when closed again", async () => {
                const alice = manager.view({ scope: "alice", owned: true });
                const created = await createReady(alice);
                const unlink = fs.unlink.bind(fs);
                vi.spyOn(fs, "unlink").mockImplementation(async (filePath) => {
                    await sleep(300);
                    return unlink(filePath);
                });
                try {
                    void alice.close();
                    await alice.close();

                    expect(await fileExists(created.exportPath)).toEqual(false);
                } finally {
                    vi.restoreAllMocks();
                }
            });

            it("should not touch other scopes", async () => {
                const bob = manager.view({ scope: "bob" });
                const fromBob = await createReady(bob);
                const alice = manager.view({ scope: "alice", owned: true });
                await createReady(alice);

                await alice.close();

                expect((await bob.readExport(fromBob.exportName)).content).toContain("secret");
            });

            it("should do nothing for an unowned or unscoped view, and never close the manager", async () => {
                const shared = manager.view({ scope: "shared" });
                const scoped = await createReady(shared);
                const unscopedView = manager.view({ owned: true });
                const unscoped = await createReady(unscopedView);

                await shared.close();
                await unscopedView.close();

                expect((await shared.readExport(scoped.exportName)).content).toContain("secret");
                expect((await manager.readExport(unscoped.exportName)).content).toContain("secret");
                expect(() => manager.availableExports).not.toThrow();
            });

            it("should keep a same-name export created right after closing the view of the in-progress one", async () => {
                const alice = manager.view({ scope: "alice", owned: true });
                const exportName = "reused.json";
                const { cursor: slowCursor } = createDummyFindCursorWithDelay(
                    [{ version: "old" }, { version: "old" }],
                    200
                );
                await alice.createJSONExport({
                    input: slowCursor,
                    exportName,
                    exportTitle: "Old",
                    jsonExportFormat: "relaxed",
                });

                // Closing the owned view frees the name while the old write is still being aborted.
                const closing = alice.close();
                const created = await createReady(alice, { exportName, docs: [{ version: "new" }] });
                await closing;
                // Let the aborted write's clean-up run, if it has not already.
                await sleep(500);

                expect(alice.availableExports.map((e) => e.exportName)).toEqual([exportName]);
                expect(await fileExists(created.exportPath)).toEqual(true);
                expect((await alice.readExport(exportName)).content).toContain('"new"');
            });

            it("should allow a new export in the scope right after a close", async () => {
                const alice = manager.view({ scope: "alice", owned: true });
                await createReady(alice);

                await alice.close();
                const created = await createReady(alice, { docs: [{ name: "after" }] });

                expect((await alice.readExport(created.exportName)).content).toContain('"after"');
                expect(await fileExists(created.exportPath)).toEqual(true);
            });
        });
    });

    describe("#close", () => {
        it("should abort ongoing export and remove partial file", async () => {
            const { exportName } = getExportNameAndPath();
            const { cursor } = createDummyFindCursorWithDelay([{ name: "Test" }], 2000);
            const { exportPath } = await manager.createJSONExport({
                input: cursor,
                exportName,
                exportTitle: "Some export",
                jsonExportFormat: "relaxed",
            });
            // Wait for the pipeline to start and create the partial file, so that
            // its removal is what the assertion below actually observes.
            await vi.waitFor(
                async () => {
                    expect(await fileExists(exportPath)).toEqual(true);
                },
                { timeout: 10_000, interval: 10 }
            );

            await manager.close();

            await expect(fileExists(exportPath)).resolves.toEqual(false);
        });
    });
});

describe("#ensureExtension", () => {
    it("should append provided extension when not present", () => {
        expect(ensureExtension("random", "json")).toEqual("random.json");
        expect(ensureExtension("random.1234", "json")).toEqual("random.1234.json");
        expect(ensureExtension("/random/random-file", "json")).toEqual("/random/random-file.json");
    });
    it("should not append provided when present", () => {
        expect(ensureExtension("random.json", "json")).toEqual("random.json");
        expect(ensureExtension("random.1234.json", "json")).toEqual("random.1234.json");
        expect(ensureExtension("/random/random-file.json", "json")).toEqual("/random/random-file.json");
    });
});

describe("#isExportExpired", () => {
    it("should return true if export is expired", () => {
        const createdAt = Date.now() - 1000;
        expect(isExportExpired(createdAt, 500)).toEqual(true);
    });
    it("should return false if export is not expired", () => {
        const createdAt = Date.now();
        expect(isExportExpired(createdAt, 500)).toEqual(false);
    });
});
