import type {
    ILogger,
    ICompositeLogger,
    IMetrics,
    CloseableTransport,
    SessionCloseReason,
    DefaultMetricDefinitions,
    ISessionStore,
    NegotiatedClientState,
    SessionStoreConstructorArgs,
} from "@mongodb-js/mcp-types";
import { LogId } from "./logId.js";
import { setManagedTimeout, type ManagedTimeout } from "./managedTimeout.js";

export type { ISessionStore, SessionStoreConstructorArgs };

/**
 * Error that `ISessionStore` implementations can throw from `getSession` to
 * reject a request (e.g. when identity validation against the request headers
 * fails). Unlike returning `undefined`, which means the session does not exist
 * and may trigger implicit session initialization, throwing this error fails
 * the request without creating a session. To avoid leaking whether the
 * session exists, the response is indistinguishable from "session not found";
 * the error message is only logged server-side.
 */
/** @deprecated The per-client session concept is being removed; the 2025-era legacy path is the only remaining consumer. */
export class SessionRejectedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SessionRejectedError";
    }
}

/**
 * Error thrown from `addSession` when the store has already reached its
 * configured `maxSessions` limit. Callers should surface this distinctly
 * from a generic failure so clients can be told to retry later rather than
 * treating it as a permanent request error.
 */
/** @deprecated The per-client session concept is being removed; the 2025-era legacy path is the only remaining consumer. */
export class SessionLimitExceededError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SessionLimitExceededError";
    }
}

/** prom-client exposes a metric's declared label names at runtime, but not in its types. */
function declaredLabelNames(metric: unknown): readonly string[] {
    return (metric as { labelNames?: readonly string[] }).labelNames ?? [];
}

/**
 * Default in-memory session store for the 2025-era (legacy) HTTP path.
 *
 * @deprecated The per-client session concept is being removed; this store is now
 * used only for the 2025-era legacy transport, where sessionful serving is
 * needed to support the SDK's elicitation shim.
 */
export class SessionStore<T extends CloseableTransport = CloseableTransport> implements ISessionStore<T> {
    private readonly sessions = new Map<
        string,
        {
            logger: ILogger;
            transport: T;
            abortTimeout: ManagedTimeout;
            notificationTimeout: ManagedTimeout;
            /** Epoch ms of the last activity on this session; drives LRU eviction order. */
            lastUsedAt: number;
            /** Metrics this session's lifecycle series are recorded through. */
            metrics: IMetrics<DefaultMetricDefinitions>;
        }
    >();

    private readonly idleTimeoutMS: number;
    private readonly notificationTimeoutMS: number;
    private readonly maxSessions: number;
    /** Min idle time (ms) before the LRU session may be evicted to admit a new one. */
    private readonly evictionIdleGraceMS: number;
    private readonly logger: ILogger;
    private readonly metrics: IMetrics<DefaultMetricDefinitions>;

    constructor(params: SessionStoreConstructorArgs<DefaultMetricDefinitions>) {
        const { options, logger, metrics } = params;
        this.idleTimeoutMS = options.idleTimeoutMS;
        this.notificationTimeoutMS = options.notificationTimeoutMS;
        this.maxSessions = options.maxSessions;
        // Default 2 min, but never >= idleTimeoutMS: the reaper already removes sessions
        // idle past idleTimeoutMS, so a larger grace would make eviction a no-op.
        this.evictionIdleGraceMS = Math.min(options.evictionIdleGraceMS ?? 120_000, this.idleTimeoutMS);
        this.logger = logger;
        this.metrics = metrics;

        if (this.idleTimeoutMS <= 0) {
            throw new Error("idleTimeoutMS must be greater than 0");
        }
        if (this.notificationTimeoutMS <= 0) {
            throw new Error("notificationTimeoutMS must be greater than 0");
        }
        if (this.idleTimeoutMS <= this.notificationTimeoutMS) {
            throw new Error("idleTimeoutMS must be greater than notificationTimeoutMS");
        }
        if (this.maxSessions < 1) {
            throw new Error("maxSessions must be at least 1");
        }
    }

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async getSession(sessionId: string, _headers?: Record<string, unknown>): Promise<T | undefined> {
        this.resetTimeout(sessionId);
        return Promise.resolve(this.sessions.get(sessionId)?.transport);
    }

    /**
     * Returns whether a session with the given id exists in this store.
     *
     * Unlike `getSession`, this does not reset the session's idle
     * timeout, so it is safe to call when probing on behalf of requests that
     * may not be served (e.g. authorization checks) without extending the
     * session's lifetime.
     */
    hasSession(sessionId: string): boolean {
        return this.sessions.has(sessionId);
    }

    private resetTimeout(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        session.abortTimeout.restart();
        session.notificationTimeout.restart();
        session.lastUsedAt = Date.now();
    }

    private findEvictableSession(): string | undefined {
        const now = Date.now();
        let oldestId: string | undefined;
        let oldestLastUsedAt = Infinity;
        for (const [id, session] of this.sessions.entries()) {
            if (session.lastUsedAt < oldestLastUsedAt) {
                oldestLastUsedAt = session.lastUsedAt;
                oldestId = id;
            }
        }
        if (oldestId === undefined || now - oldestLastUsedAt < this.evictionIdleGraceMS) {
            return undefined;
        }
        return oldestId;
    }

    private sendNotification(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) {
            this.logger.warning({
                id: LogId.sessionCloseNotificationFailure,
                context: "sessionStore",
                message: `session ${sessionId} not found, no notification delivered`,
            });
            return;
        }
        session.logger.info({
            id: LogId.sessionCloseNotification,
            context: "sessionStore",
            message: "Session is about to be closed due to inactivity",
        });
    }

    async addSession(params: {
        sessionId: string;
        transport: T;
        logger: ILogger;
        session?: { logger: ICompositeLogger };
        headers?: Record<string, unknown>;
        /** Defaults to the store's own instance; a labeled sibling scopes this session's labels. */
        metrics?: IMetrics<DefaultMetricDefinitions>;
    }): Promise<void> {
        const { sessionId, transport, logger } = params;
        const metrics = params.metrics ?? this.metrics;
        this.assertLabelsMatch(metrics);
        if (this.sessions.has(sessionId)) {
            throw new Error(`Session ${sessionId} already exists`);
        }
        if (this.sessions.size >= this.maxSessions) {
            // At capacity: rather than hard-rejecting, evict the least-recently-used
            // session if it has been idle at least evictionIdleGraceMS — a local-only
            // close that frees a slot while the evicted client can transparently
            // re-hydrate on its next request. If nothing is idle enough, reject. This
            // stays fully synchronous (no await before the insert below), so concurrent
            // addSession calls run to completion one at a time and can't race past the cap.
            const victimId = this.findEvictableSession();
            if (victimId === undefined) {
                this.logger.warning({
                    id: LogId.streamableHttpTransportSessionLimitExceeded,
                    context: "sessionStore",
                    message: `Refusing to create session ${sessionId}: maxSessions limit of ${this.maxSessions} reached and no session is idle past the eviction grace`,
                });
                throw new SessionLimitExceededError(`Session limit of ${this.maxSessions} concurrent sessions reached`);
            }
            void this.closeSession({ sessionId: victimId, reason: "evicted" }).catch((error) => {
                this.logger.error({
                    id: LogId.streamableHttpTransportCloseFailure,
                    context: "sessionStore",
                    message: `Error evicting session ${victimId}: ${error instanceof Error ? error.message : String(error)}`,
                });
            });
        }
        const abortTimeout = setManagedTimeout(async () => {
            const activeSession = this.sessions.get(sessionId);
            if (activeSession) {
                activeSession.logger.info({
                    id: LogId.sessionCloseNotification,
                    context: "sessionStore",
                    message: "Session closed due to inactivity",
                });
                await this.closeSession({ sessionId, reason: "idle_timeout" });
            }
        }, this.idleTimeoutMS);
        const notificationTimeout = setManagedTimeout(
            () => this.sendNotification(sessionId),
            this.notificationTimeoutMS
        );
        this.sessions.set(sessionId, {
            transport,
            abortTimeout,
            notificationTimeout,
            logger,
            lastUsedAt: Date.now(),
            metrics,
        });
        // Track session created metric
        metrics.get("sessionCreated").inc(metrics.labels);
        metrics.get("sessionsActive").inc(metrics.labels);
        return Promise.resolve();
    }

    async closeSession({
        sessionId,
        reason = "unknown",
    }: {
        sessionId: string;
        reason?: SessionCloseReason;
    }): Promise<void> {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        // Remove from map before closing transport so that a re-entrant
        // onsessionclosed callback (fired by transport.close()) sees the
        // session as already gone and doesn't double-count metrics.
        this.sessions.delete(sessionId);

        // Recorded on removal so the metrics track store membership even while
        // transport.close() is pending, e.g. for a session evicted by addSession.
        session.metrics.get("sessionClosed").inc({ ...session.metrics.labels, reason });
        session.metrics.get("sessionsActive").dec(session.metrics.labels);

        session.abortTimeout.cancel();
        session.notificationTimeout.cancel();

        if (reason !== "transport_closed") {
            // Only close the transport when the server initiates the close.
            try {
                await session.transport.close();
            } catch (error) {
                this.logger.error({
                    id: LogId.sessionCloseFailure,
                    context: "streamableHttpTransport",
                    message: `Error closing transport ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
                });
            }
        }
    }

    /**
     * The session metrics and the supplied metrics must agree on labels before
     * a session is admitted. prom-client does not reject a declared label that
     * is missing (it records a label-less series), and it throws on a supplied
     * label the metric does not declare — both are wiring errors that should
     * fail here, not at emission time.
     */
    private assertLabelsMatch(metrics: IMetrics<DefaultMetricDefinitions>): void {
        for (const key of ["sessionCreated", "sessionClosed", "sessionsActive"] as const) {
            const supplied = key === "sessionClosed" ? { ...metrics.labels, reason: "" } : metrics.labels;
            const declared = declaredLabelNames(metrics.get(key));
            const missing = declared.filter((name) => !(name in supplied));
            const undeclared = Object.keys(supplied).filter((name) => !declared.includes(name));
            if (missing.length > 0 || undeclared.length > 0) {
                throw new Error(
                    `Session metric ${key} label mismatch: missing [${missing.join(", ")}], undeclared [${undeclared.join(", ")}]`
                );
            }
        }
    }

    async closeAllSessions(): Promise<void> {
        await Promise.all(
            Array.from(this.sessions.keys(), (sessionId) => this.closeSession({ sessionId, reason: "server_stop" }))
        );
    }

    /**
     * The in-memory store does not persist negotiated client state: a session
     * it evicts loses its transport too, and restoring client state is only
     * meaningful with durable session storage. Restored sessions therefore
     * behave as capability-less unless a subclass overrides these.
     */
    /* eslint-disable @typescript-eslint/no-unused-vars */
    // eslint-disable-next-line max-params -- public interface contract (ISessionStore.saveNegotiatedClientState); callers in legacyMcpHttpHandler depend on the positional shape
    saveNegotiatedClientState(
        sessionId: string,
        state: NegotiatedClientState,
        headers?: Record<string, unknown>
    ): Promise<void> {
        return Promise.resolve();
    }

    loadNegotiatedClientState(
        sessionId: string,
        headers?: Record<string, unknown>
    ): Promise<NegotiatedClientState | undefined> {
        return Promise.resolve(undefined);
    }
    /* eslint-enable @typescript-eslint/no-unused-vars */
}

/**
 * A function to create a custom SessionStore instance.
 * When provided, the runner will use this function instead of the default SessionStore constructor.
 *
 * @deprecated The per-client session concept is being removed; the 2025-era legacy path is the only remaining consumer.
 */
export type CreateSessionStoreFn<
    TTransport extends CloseableTransport = CloseableTransport,
    TMetrics extends DefaultMetricDefinitions = DefaultMetricDefinitions,
> = (args: SessionStoreConstructorArgs<TMetrics>) => ISessionStore<TTransport>;

/**
 * Creates a default SessionStore instance from the provided constructor arguments.
 *
 * @deprecated The per-client session concept is being removed; the 2025-era legacy path is the only remaining consumer.
 */
export function createDefaultSessionStore<
    TTransport extends CloseableTransport = CloseableTransport,
    TMetrics extends DefaultMetricDefinitions = DefaultMetricDefinitions,
>(params: SessionStoreConstructorArgs<TMetrics>): SessionStore<TTransport> {
    return new SessionStore(params);
}
