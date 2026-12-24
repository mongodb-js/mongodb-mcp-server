import { z } from "zod";
import path from "path";
import fs from "fs/promises";
import EventEmitter, { once } from "events";
import { createHash } from "crypto";
import { createWriteStream } from "fs";
import type { AggregationCursor, FindCursor } from "mongodb";
import type { EJSONOptions } from "bson";
import { EJSON, ObjectId } from "bson";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { LogId, type LoggerBase } from "@mongodb-js/mcp-core";
import type { MongoLogId } from "@mongodb-js/mcp-types";
import { stringifyRelaxedEJSON } from "../helpers/stringifyRelaxedEJSON.js";

/** Options for `ExportsManager`, including the resolved per-session export directory. */
export type ExportsManagerOptions = {
    exportsPath: string;
    exportsDirectoryPath: string;
    exportTimeoutMs: number;
    exportCleanupIntervalMs: number;
};

export const jsonExportFormat = z.enum(["relaxed", "canonical"]);
export type JSONExportFormat = z.infer<typeof jsonExportFormat>;

export type CreateJSONExportParams = {
    input: FindCursor | AggregationCursor;
    exportName: string;
    exportTitle: string;
    jsonExportFormat: JSONExportFormat;
};

export interface CommonExportData {
    exportName: string;
    exportTitle: string;
    exportURI: string;
    exportPath: string;
}

export interface ReadyExport extends CommonExportData {
    exportStatus: "ready";
    exportCreatedAt: number;
    docsTransformed: number;
}

export interface InProgressExport extends CommonExportData {
    exportStatus: "in-progress";
}

export type StoredExport = ReadyExport | InProgressExport;

/**
 * Ideally just exportName and exportURI should be made publicly available but
 * we also make exportPath available because the export tool, also returns the
 * exportPath in its response when the MCP server is running connected to stdio
 * transport. The reasoning behind this is that a few clients, Cursor in
 * particular, as of the date of this writing (7 August 2025) cannot refer to
 * resource URIs which means they have no means to access the exported resource.
 * As of this writing, majority of the usage of our MCP server is behind STDIO
 * transport so we can assume that for most of the usages, if not all, the MCP
 * server will be running on the same machine as of the MCP client and thus we
 * can provide the local path to export so that these clients which do not still
 * support parsing resource URIs, can still work with the exported data. We
 * expect for clients to catch up and implement referencing resource URIs at
 * which point it would be safe to remove the `exportPath` from the publicly
 * exposed properties of an export.
 *
 * The editors that we would like to watch out for are Cursor and Windsurf as
 * they don't yet support working with Resource URIs.
 *
 * Ref Cursor: https://forum.cursor.com/t/cursor-mcp-resource-feature-support/50987
 * JIRA: https://jira.mongodb.org/browse/MCP-104 */
export type AvailableExport = Pick<StoredExport, "exportName" | "exportTitle" | "exportURI" | "exportPath">;

/**
 * What a server gets to work with exports: create, list and read the exports of
 * one scope, and close when the server closes. Returned by
 * {@link ExportsManager.view}; a server never holds the {@link ExportsManager}
 * itself, so closing a server can never shut down the manager.
 */
export interface ExportsRegistry {
    /** The ready, unexpired exports of this registry's scope. */
    readonly availableExports: AvailableExport[];
    /** Reads an export of this registry's scope; rejects when it is missing, expired or still being generated. */
    readExport(exportName: string): Promise<{ content: string; docsTransformed: number }>;
    /** Starts an export in this registry's scope. */
    createJSONExport(params: CreateJSONExportParams): Promise<AvailableExport>;
    /**
     * Called when the server using this registry closes. For an owned view
     * (see {@link ExportsManager.view}) it removes the scope's exports: ready
     * exports are deleted, in-progress exports are aborted and their partial
     * files deleted. For an unowned view it does nothing. It never closes the
     * {@link ExportsManager}.
     */
    close(): Promise<void>;
    /**
     * The manager's events. They cover the exports of every scope, so they must
     * not be forwarded to clients unfiltered, and only long-lived servers
     * (stdio, dry-run) should subscribe.
     */
    readonly events: Pick<EventEmitter<ExportsManagerEvents>, "on" | "off" | "once">;
}

export type ExportsManagerEvents = {
    closed: [];
    /** An export was removed after being available (expired, or its owned view closed). Payload: the export URI. */
    "export-expired": [string];
    /** An export became available. Payload: the export URI. */
    "export-available": [string];
};

/** The unscoped scope (stdio, dry-run) is keyed by `undefined`, so no string scope can collide with it. */
type ScopeKey = string | undefined;

/**
 * Process-wide store of exported data, partitioned by connection scope.
 *
 * Each export belongs to exactly one scope, and is listed, read and replaced
 * only through that scope. Servers get a view, never the manager:
 * `view()` for single-client transports (stdio, dry-run; the unscoped scope),
 * and `view({ scope, owned })` with the same scope and ownership as the
 * connection registry for multi-client transports (HTTP);
 * `createServerFromConfig` does this. The manager's own `availableExports`,
 * `readExport` and `createJSONExport` act on the unscoped scope.
 *
 * Exports are removed when they expire (`exportTimeoutMs`), when an owned view
 * is closed, or when the manager closes. {@link ExportsManager.close} shuts
 * down exports for the whole process.
 *
 * Events on the shared manager cover exports of every scope and are not meant
 * to be forwarded to the clients unfiltered.
 */
export class ExportsManager extends EventEmitter<ExportsManagerEvents> {
    /** Exports by scope, then by export name. A scope's map is deleted with its last export. */
    private readonly scopes = new Map<ScopeKey, Map<StoredExport["exportName"], StoredExport>>();
    /**
     * Per in-progress export: aborts its write (on release; combined with the
     * shutdown signal), and resolves once the write has stopped for any reason,
     * so its file is only deleted when nothing writes to it any more.
     */
    private readonly inProgressWrites = new WeakMap<
        InProgressExport,
        { abortController: AbortController; writeStopped: Promise<void> }
    >();
    /**
     * Tail of each scope's file-operation queue. File-system changes for one
     * scope (open a new export file, delete an export file, remove the scope's
     * directory) run one at a time in request order, so a deletion can never
     * hit a newer file at the same path. Dropped when the queue goes idle.
     */
    private readonly fileQueues = new Map<ScopeKey, Promise<void>>();
    private exportsCleanupInProgress: boolean = false;
    private exportsCleanupInterval?: NodeJS.Timeout;
    private readonly shutdownController: AbortController = new AbortController();

    private readonly options: ExportsManagerOptions;
    private readonly logger: LoggerBase;

    private constructor({ options, logger }: { options: ExportsManagerOptions; logger: LoggerBase }) {
        super();
        this.options = options;
        this.logger = logger;
    }

    /**
     * Returns an {@link ExportsRegistry} for `scope` (without a scope: the
     * unscoped scope, for stdio and dry-run). It creates, lists and reads only
     * that scope's exports, and another scope's export behaves exactly like a
     * missing one (including for name reuse). `owned` mirrors the connection
     * registry: closing an owned view removes the scope's exports; closing an
     * unowned or unscoped view does nothing.
     *
     * Views hold no state: every call looks the scope up in the manager.
     */
    public view({ scope, owned = false }: { scope?: string; owned?: boolean } = {}): ExportsRegistry {
        const listScopedExports = (): AvailableExport[] => this.listExports(scope);
        return {
            get availableExports(): AvailableExport[] {
                return listScopedExports();
            },
            readExport: (exportName: string): Promise<{ content: string; docsTransformed: number }> =>
                this.readScopedExport(exportName, scope),
            createJSONExport: (params: CreateJSONExportParams): Promise<AvailableExport> =>
                this.createScopedExport(params, scope),
            close: (): Promise<void> => (owned && scope !== undefined ? this.releaseScope(scope) : Promise.resolve()),
            events: this,
        };
    }

    public get availableExports(): AvailableExport[] {
        return this.listExports(undefined);
    }

    public readExport(exportName: string): Promise<{ content: string; docsTransformed: number }> {
        return this.readScopedExport(exportName, undefined);
    }

    public createJSONExport(params: CreateJSONExportParams): Promise<AvailableExport> {
        return this.createScopedExport(params, undefined);
    }

    private isReady(storedExport: StoredExport): storedExport is ReadyExport {
        return (
            storedExport.exportStatus === "ready" &&
            !isExportExpired(storedExport.exportCreatedAt, this.options.exportTimeoutMs)
        );
    }

    private listExports(scope: ScopeKey): AvailableExport[] {
        this.assertIsNotShuttingDown();
        return [...(this.scopes.get(scope)?.values() ?? [])]
            .filter((storedExport) => this.isReady(storedExport))
            .map(({ exportName, exportTitle, exportURI, exportPath }) => ({
                exportName,
                exportTitle,
                exportURI,
                exportPath,
            }));
    }

    protected init(): void {
        if (!this.exportsCleanupInterval) {
            this.exportsCleanupInterval = setInterval(
                () => void this.cleanupExpiredExports(),
                this.options.exportCleanupIntervalMs
            );
        }
    }

    public async close(): Promise<void> {
        if (this.shutdownController.signal.aborted) {
            return;
        }
        try {
            clearInterval(this.exportsCleanupInterval);
            this.shutdownController.abort();
            this.scopes.clear();
            // Let queued and running file operations finish first: queued file
            // opens now skip themselves (the signal is aborted), so nothing
            // recreates the directory after it is removed.
            await Promise.allSettled([...this.fileQueues.values()]);
            await fs.rm(this.options.exportsDirectoryPath, { force: true, recursive: true });
            this.emit("closed");
        } catch (error) {
            this.logger.error({
                id: LogId.exportCloseError,
                context: "Error while closing ExportsManager",
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private async readScopedExport(
        exportName: string,
        scope: ScopeKey
    ): Promise<{ content: string; docsTransformed: number }> {
        try {
            this.assertIsNotShuttingDown();
            exportName = decodeAndNormalize(exportName);
            const exportHandle = this.scopes.get(scope)?.get(exportName);
            if (exportHandle?.exportStatus === "in-progress") {
                throw new Error("Requested export is still being generated. Try again later.");
            }
            // Missing, expired and another scope's exports must be indistinguishable.
            if (!exportHandle || !this.isReady(exportHandle)) {
                throw new Error("Requested export has either expired or does not exist.");
            }

            const { exportPath, docsTransformed } = exportHandle;

            return {
                content: await fs.readFile(exportPath, { encoding: "utf8", signal: this.shutdownController.signal }),
                docsTransformed,
            };
        } catch (error) {
            this.logger.error({
                id: LogId.exportReadError,
                context: `Error when reading export - ${exportName}`,
                message: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
    }

    // eslint-disable-next-line @typescript-eslint/require-await -- async to avoid using Promise helpers internally.
    private async createScopedExport(
        { input, exportName, exportTitle, jsonExportFormat }: CreateJSONExportParams,
        scope: ScopeKey
    ): Promise<AvailableExport> {
        try {
            this.assertIsNotShuttingDown();
            const exportNameWithExtension = decodeAndNormalize(ensureExtension(exportName, "json"));
            assertIsFileName(exportNameWithExtension);
            this.freeExportName(scope, exportNameWithExtension);
            const exportURI = `exported-data://${encodeURIComponent(exportNameWithExtension)}`;
            const exportFilePath = path.join(this.scopeDirectory(scope), exportNameWithExtension);
            const inProgressExport: InProgressExport = {
                exportName: exportNameWithExtension,
                exportTitle,
                exportPath: exportFilePath,
                exportURI: exportURI,
                exportStatus: "in-progress",
            };
            this.addToScope(scope, inProgressExport);

            const abortController = new AbortController();
            let markWriteStopped!: () => void;
            const writeStopped = new Promise<void>((resolve) => (markWriteStopped = resolve));
            this.inProgressWrites.set(inProgressExport, { abortController, writeStopped });
            void this.startExport({
                input,
                jsonExportFormat,
                scope,
                inProgressExport,
                signal: AbortSignal.any([this.shutdownController.signal, abortController.signal]),
                markWriteStopped,
            });
            return {
                exportName: exportNameWithExtension,
                exportTitle,
                exportURI,
                exportPath: exportFilePath,
            };
        } catch (error) {
            this.logger.error({
                id: LogId.exportCreationError,
                context: "Error when registering JSON export request",
                message: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
    }

    /**
     * Makes sure `exportName` is free in `scope`. Throws when an export with
     * that name is in progress or available. An expired export that has not
     * been cleaned up yet no longer exists for the caller, so it is removed;
     * its file deletion is queued before the new export's file is opened.
     */
    private freeExportName(scope: ScopeKey, exportName: string): void {
        const existing = this.scopes.get(scope)?.get(exportName);
        if (!existing) {
            return;
        }
        if (existing.exportStatus === "in-progress" || this.isReady(existing)) {
            throw new Error("Export with same name is either already available or being generated.");
        }
        void this.removeExport(scope, existing);
    }

    /** Records `storedExport` in its scope's map, creating the map on first use. */
    private addToScope(scope: ScopeKey, storedExport: StoredExport): void {
        let bucket = this.scopes.get(scope);
        if (!bucket) {
            bucket = new Map();
            this.scopes.set(scope, bucket);
        }
        bucket.set(storedExport.exportName, storedExport);
    }

    private async startExport({
        input,
        jsonExportFormat,
        scope,
        inProgressExport,
        signal,
        markWriteStopped,
    }: {
        input: FindCursor | AggregationCursor;
        jsonExportFormat: JSONExportFormat;
        scope: ScopeKey;
        inProgressExport: InProgressExport;
        signal: AbortSignal;
        markWriteStopped: () => void;
    }): Promise<void> {
        let docsTransformed: number;
        try {
            // Create the directory and open the file inside the scope's queue,
            // after any queued deletion of the same path.
            const outputStream = await this.runInScopeQueue(scope, async () => {
                // Released or closed while waiting in the queue: do not create the file.
                signal.throwIfAborted();
                await fs.mkdir(this.scopeDirectory(scope), { recursive: true });
                const stream = createWriteStream(inProgressExport.exportPath);
                await once(stream, "open");
                return stream;
            });
            const ejsonTransform = this.docToEJSONStream(this.getEJSONOptionsForFormat(jsonExportFormat));
            await pipeline([input.stream(), ejsonTransform, outputStream], { signal });
            docsTransformed = ejsonTransform.docsTransformed;
        } catch (error) {
            this.logger.error({
                id: LogId.exportCreationError,
                context: `Error when generating JSON export for ${inProgressExport.exportName}`,
                message: error instanceof Error ? error.message : String(error),
            });
            if (this.shutdownController.signal.aborted) {
                // Closing: no new export can take this path any more.
                void this.removeFile({
                    scope,
                    filePath: inProgressExport.exportPath,
                    logId: LogId.exportCreationCleanupError,
                });
            } else {
                // Drops the entry and queues deletion of the partial file; does
                // nothing if a release already did both.
                void this.removeExport(scope, inProgressExport);
            }
            return;
        } finally {
            markWriteStopped();
            void input.close();
        }

        const bucket = this.scopes.get(scope);
        if (bucket?.get(inProgressExport.exportName) !== inProgressExport) {
            // Released (its file deletion is already queued) or closed while the
            // export was finishing: do not announce it.
            return;
        }
        bucket.set(inProgressExport.exportName, {
            ...inProgressExport,
            exportCreatedAt: Date.now(),
            exportStatus: "ready",
            docsTransformed,
        });
        this.emit("export-available", inProgressExport.exportURI);
    }

    /**
     * The only way an export is removed. Does nothing unless `storedExport` is
     * still the scope's current entry for its name (it may have been removed or
     * replaced since the caller looked it up). The file deletion is queued in
     * the scope's file queue right away, so a new export with the same name,
     * whose file is opened through the same queue, can never be hit by it. For
     * an in-progress export the write is aborted and the queued deletion waits
     * until the write has stopped. Ready exports are announced as expired. A
     * scope's map and directory go with its last export.
     */
    private removeExport(scope: ScopeKey, storedExport: StoredExport): Promise<void> {
        const bucket = this.scopes.get(scope);
        if (bucket?.get(storedExport.exportName) !== storedExport) {
            return Promise.resolve();
        }
        bucket.delete(storedExport.exportName);
        if (bucket.size === 0) {
            this.scopes.delete(scope);
        }
        if (storedExport.exportStatus === "in-progress") {
            const write = this.inProgressWrites.get(storedExport);
            write?.abortController.abort();
            return this.removeFile({
                scope,
                filePath: storedExport.exportPath,
                logId: LogId.exportCreationCleanupError,
                after: write?.writeStopped,
            });
        }
        this.emit("export-expired", storedExport.exportURI);
        return this.removeFile({ scope, filePath: storedExport.exportPath, logId: LogId.exportCleanupError });
    }

    /** Removes an owned scope's exports (see {@link ExportsRegistry.close}). */
    private async releaseScope(scope: string): Promise<void> {
        const bucket = this.scopes.get(scope);
        if (bucket) {
            await Promise.allSettled(
                [...bucket.values()].map((storedExport) => this.removeExport(scope, storedExport))
            );
        }
        // An earlier release of this scope may still be deleting its files.
        await this.fileQueues.get(scope);
    }

    /**
     * Queues deletion of an export file (after `after`, when given), then of the
     * scope's directory if the scope has no exports left.
     */
    private removeFile({
        scope,
        filePath,
        logId,
        after,
    }: {
        scope: ScopeKey;
        filePath: string;
        logId: MongoLogId;
        after?: Promise<void>;
    }): Promise<void> {
        return this.runInScopeQueue(scope, async () => {
            await after;
            await this.ignoringMissing({
                removal: fs.unlink(filePath),
                logId,
                logContext: `Error when removing export file ${filePath}`,
            });
            if (scope !== undefined && !this.scopes.has(scope)) {
                await this.ignoringMissing({
                    removal: fs.rmdir(this.scopeDirectory(scope)),
                    logId,
                    logContext: "Error when removing an export scope directory",
                });
            }
        });
    }

    /** Runs `operation` after every earlier file operation of `scope` has finished. */
    private async runInScopeQueue<T>(scope: ScopeKey, operation: () => Promise<T>): Promise<T> {
        const previous = this.fileQueues.get(scope);
        // Register this operation as the scope's new tail before awaiting
        // anything, so an operation queued after this one waits for it.
        let markDone!: () => void;
        const done = new Promise<void>((resolve) => (markDone = resolve));
        this.fileQueues.set(scope, done);
        try {
            await previous; // a tail only ever resolves, never rejects
            return await operation();
        } finally {
            markDone();
            // Drop the queue once idle, unless a later operation already took the tail.
            if (this.fileQueues.get(scope) === done) {
                this.fileQueues.delete(scope);
            }
        }
    }

    /** Scoped exports live in a directory named by a hash of the scope; the raw scope never reaches a path. */
    private scopeDirectory(scope: ScopeKey): string {
        if (scope === undefined) {
            return this.options.exportsDirectoryPath;
        }
        return path.join(this.options.exportsDirectoryPath, createHash("sha256").update(scope).digest("hex"));
    }

    private getEJSONOptionsForFormat(format: JSONExportFormat): EJSONOptions | undefined {
        switch (format) {
            case "relaxed":
                return { relaxed: true };
            case "canonical":
                return { relaxed: false };
            default:
                return undefined;
        }
    }

    private docToEJSONStream(ejsonOptions: EJSONOptions | undefined): Transform & { docsTransformed: number } {
        let docsTransformed = 0;
        const result = Object.assign(
            new Transform({
                objectMode: true,
                // eslint-disable-next-line max-params -- Node stream Transform callback signature
                transform(chunk: unknown, encoding, callback): void {
                    try {
                        const doc =
                            ejsonOptions?.relaxed === false
                                ? EJSON.stringify(chunk, undefined, undefined, ejsonOptions)
                                : stringifyRelaxedEJSON(chunk);
                        if (docsTransformed === 0) {
                            this.push("[" + doc);
                        } else {
                            this.push(",\n" + doc);
                        }
                        docsTransformed++;
                        callback();
                    } catch (err) {
                        callback(err as Error);
                    }
                },
                flush(callback): void {
                    if (docsTransformed === 0) {
                        this.push("[]");
                    } else {
                        this.push("]");
                    }
                    result.docsTransformed = docsTransformed;
                    callback();
                },
            }),
            { docsTransformed }
        );

        return result;
    }

    private async cleanupExpiredExports(): Promise<void> {
        if (this.exportsCleanupInProgress) {
            return;
        }

        this.exportsCleanupInProgress = true;
        try {
            const removals: Promise<void>[] = [];
            for (const [scope, bucket] of this.scopes) {
                for (const storedExport of [...bucket.values()]) {
                    if (
                        storedExport.exportStatus === "ready" &&
                        isExportExpired(storedExport.exportCreatedAt, this.options.exportTimeoutMs)
                    ) {
                        removals.push(this.removeExport(scope, storedExport));
                    }
                }
            }
            await Promise.allSettled(removals);
        } catch (error) {
            this.logger.error({
                id: LogId.exportCleanupError,
                context: "Error when cleaning up exports",
                message: error instanceof Error ? error.message : String(error),
            });
        } finally {
            this.exportsCleanupInProgress = false;
        }
    }

    /** Awaits a file-system removal, ignoring "already gone" and "directory not empty"; logs anything else. */
    private async ignoringMissing({
        removal,
        logId,
        logContext,
    }: {
        removal: Promise<void>;
        logId: MongoLogId;
        logContext: string;
    }): Promise<void> {
        try {
            await removal;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
                this.logger.error({
                    id: logId,
                    context: logContext,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    private assertIsNotShuttingDown(): void {
        if (this.shutdownController.signal.aborted) {
            throw new Error("ExportsManager is shutting down.");
        }
    }

    static init({
        options,
        logger,
        sessionId = new ObjectId().toString(),
    }: {
        options: Omit<ExportsManagerOptions, "exportsDirectoryPath">;
        logger: LoggerBase;
        sessionId?: string;
    }): ExportsManager {
        const exportsManagerOptions: ExportsManagerOptions = {
            ...options,
            exportsDirectoryPath: path.join(options.exportsPath, sessionId),
        };
        const exportsManager = new ExportsManager({ options: exportsManagerOptions, logger });
        exportsManager.init();
        return exportsManager;
    }
}

/**
 * Export names become file names inside their scope's directory, so they must
 * be a single path segment. Checked after decoding and normalization, before
 * any path is built. `\\` is checked explicitly because `path.basename` only
 * treats it as a separator on Windows.
 */
function assertIsFileName(exportName: string): void {
    if (exportName.includes("/") || exportName.includes("\\") || path.basename(exportName) !== exportName) {
        throw new Error("Export name must be a file name without path separators.");
    }
}

function decodeAndNormalize(text: string): string {
    return decodeURIComponent(text).normalize("NFKC");
}

/**
 * Ensures the path ends with the provided extension */
export function ensureExtension(pathOrName: string, extension: string): string {
    const extWithDot = extension.startsWith(".") ? extension : `.${extension}`;
    if (pathOrName.endsWith(extWithDot)) {
        return pathOrName;
    }
    return `${pathOrName}${extWithDot}`;
}

export function isExportExpired(createdAt: number, exportTimeoutMs: number): boolean {
    return Date.now() - createdAt > exportTimeoutMs;
}
