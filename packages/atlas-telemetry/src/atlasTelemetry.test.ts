import {
    ApiClient,
    ApiClientError,
    AuthProviderFactory,
    userAgentFromServerMetadata,
} from "@mongodb-js/mcp-atlas-api-client";
import {
    AtlasTelemetry,
    DEFAULT_TELEMETRY_SOURCE,
    nextBackoffMs,
    BATCH_SIZE,
    SEND_INTERVAL_MS,
    INITIAL_BACKOFF_MS,
    MAX_BACKOFF_MS,
    type TelemetryConfig,
} from "./atlasTelemetry.js";
import type {
    TelemetryBaseEvent,
    TelemetryBaseEventInput,
    TelemetryCommonProperties,
    TelemetryEvent,
    TelemetryResult,
} from "./types.js";
import { EventCache } from "./eventCache.js";
import { afterAll, afterEach, beforeEach, describe, it, vi, expect } from "vitest";

vi.mock("./containerEnv.js", () => ({ detectContainerEnv: vi.fn().mockResolvedValue(false) }));
import { NoopLogger, Keychain } from "@mongodb-js/mcp-core";
import type { MockedFunction, Mock } from "vitest";
import type { IDeviceId } from "@mongodb-js/mcp-types";

function expectDefined<T>(arg: T): asserts arg is Exclude<T, undefined | null> {
    expect(arg).toBeDefined();
    expect(arg).not.toBeNull();
}

const TEST_SERVER_METADATA = { mcpServerName: "test-server", version: "1.0.0" };

// Restore any spies installed by individual describe blocks so tests in
// different blocks don't interfere with each other.
afterAll(() => {
    vi.restoreAllMocks();
});

describe("nextBackoffMs", () => {
    it("should double the current backoff", () => {
        expect(nextBackoffMs(60_000)).toBe(120_000);
        expect(nextBackoffMs(120_000)).toBe(240_000);
    });

    it("should cap at MAX_BACKOFF_MS", () => {
        expect(nextBackoffMs(MAX_BACKOFF_MS)).toBe(MAX_BACKOFF_MS);
        expect(nextBackoffMs(MAX_BACKOFF_MS / 2 + 1)).toBe(MAX_BACKOFF_MS);
    });
});

describe("AtlasTelemetry", () => {
    let mockApiClient: {
        sendEvents: MockedFunction<(events: unknown[], options?: { signal?: AbortSignal }) => Promise<void>>;
        validateAuthConfig: MockedFunction<() => Promise<void>>;
        isAuthConfigured: MockedFunction<() => boolean>;
    };
    let mockEventCache: {
        size: number;
        getEvents: MockedFunction<() => { id: number; event: TelemetryBaseEvent }[]>;
        removeEvents: MockedFunction<(ids: number[]) => void>;
        appendEvents: MockedFunction<(events: TelemetryBaseEvent[]) => void>;
        processOldestBatch: MockedFunction<
            <T>(
                batchSize: number,
                processor: (events: TelemetryBaseEvent[]) => Promise<{ removeProcessed: boolean; result: T }>
            ) => Promise<T | undefined>
        >;
    };
    let keychain: Keychain;
    let telemetry: AtlasTelemetry;
    let mockDeviceId: IDeviceId;
    const mcpClient = { name: "test-agent", version: "1.0.0" };

    type TestAtlasTelemetryOptions = {
        commonPropertiesOverride?: () => Partial<TelemetryCommonProperties>;
    };

    class TestAtlasTelemetry extends AtlasTelemetry {
        private readonly commonPropertiesOverride?: () => Partial<TelemetryCommonProperties>;

        constructor(config: TelemetryConfig, options: TestAtlasTelemetryOptions = {}) {
            super(config);
            this.commonPropertiesOverride = options.commonPropertiesOverride;
        }

        public override getCommonProperties(): TelemetryCommonProperties {
            return {
                ...super.getCommonProperties(),
                transport: "stdio",
                mcp_client_version: mcpClient.version,
                mcp_client_name: mcpClient.name,
                config_atlas_auth: mockApiClient.isAuthConfigured() ? "true" : "false",
                config_connection_string: "false",
                ...this.commonPropertiesOverride?.(),
            };
        }

        static createForTest(config: TelemetryConfig, options: TestAtlasTelemetryOptions = {}): TestAtlasTelemetry {
            const instance = new TestAtlasTelemetry(config, options);
            void instance.setup();
            return instance;
        }
    }

    function createAtlasTelemetry(
        overrides: Partial<TelemetryConfig> & TestAtlasTelemetryOptions = {}
    ): AtlasTelemetry {
        const { commonPropertiesOverride, ...configOverrides } = overrides;
        const serverMetadata = configOverrides.serverMetadata ?? TEST_SERVER_METADATA;

        return TestAtlasTelemetry.createForTest(
            {
                logger: new NoopLogger(),
                deviceId: mockDeviceId,
                apiClient: mockApiClient as unknown as ApiClient,
                keychain,
                enabled: true,
                serverMetadata,
                eventCache: mockEventCache as unknown as EventCache<TelemetryEvent<TelemetryCommonProperties>>,
                ...configOverrides,
            },
            { commonPropertiesOverride }
        );
    }

    // In-memory store backing the stateful mock EventCache
    let _cachedEvents: TelemetryBaseEvent[] = [];
    // Serializes processOldestBatch calls, mirroring EventCache.runExclusive so
    // concurrent sendBatch calls cannot read and send the same events twice.
    let _cacheLock: Promise<unknown> = Promise.resolve();

    function createTestEvent(options?: {
        result?: TelemetryResult;
        component?: string;
        category?: string;
        command?: string;
        duration_ms?: number;
    }): Omit<TelemetryBaseEvent, "properties"> & {
        properties: {
            component: string;
            duration_ms: number;
            result: TelemetryResult;
            category: string;
            command: string;
        };
    } {
        return {
            timestamp: new Date().toISOString(),
            source: "mdbmcp",
            properties: {
                component: options?.component || "test-component",
                duration_ms: options?.duration_ms || 100,
                result: options?.result || "success",
                category: options?.category || "test",
                command: options?.command || "test-command",
            },
        };
    }

    /**
     * Emits events and advances fake timers to trigger the send timer.
     * Returns once the telemetry emits an outcome event.
     */
    async function emitEventsForTest(events: TelemetryBaseEventInput[]): Promise<void> {
        const eventFired = new Promise<void>((resolve) => {
            telemetry.events.once("events-emitted", resolve);
            telemetry.events.once("events-send-failed", resolve);
            telemetry.events.once("events-skipped", resolve);
        });

        telemetry.emitEvents(events);
        await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
        return eventFired;
    }

    function createRateLimitedError(): ApiClientError {
        return ApiClientError.fromError({
            response: { status: 429, statusText: "Too Many Requests" } as Response,
            error: "Too Many Requests",
        });
    }

    beforeEach(() => {
        vi.useFakeTimers();
        _cachedEvents = [];
        _cacheLock = Promise.resolve();
        vi.clearAllMocks();

        mockApiClient = {
            sendEvents: vi.fn().mockResolvedValue(undefined),
            validateAuthConfig: vi.fn().mockReturnValue(Promise.resolve()),
            isAuthConfigured: vi.fn().mockReturnValue(true),
        };

        // Stateful plain-object mock for EventCache backed by _cachedEvents.
        mockEventCache = {
            get size(): number {
                return _cachedEvents.length;
            },
            getEvents: vi.fn().mockImplementation(() => _cachedEvents.map((event, id) => ({ id, event }))),
            removeEvents: vi.fn().mockImplementation((ids: number[]) => {
                _cachedEvents = _cachedEvents.filter((_, i) => !ids.includes(i));
            }),
            appendEvents: vi.fn().mockImplementation((events: TelemetryBaseEvent[]) => {
                _cachedEvents.push(...events);
            }),
            processOldestBatch: vi
                .fn()
                .mockImplementation(
                    <T>(
                        batchSize: number,
                        processor: (events: TelemetryBaseEvent[]) => Promise<{ removeProcessed: boolean; result: T }>
                    ): Promise<T | undefined> => {
                        const run = async (): Promise<T | undefined> => {
                            const allEvents = mockEventCache.getEvents();
                            const batch = allEvents.slice(0, batchSize);
                            if (batch.length === 0) return undefined;

                            const { removeProcessed, result } = await processor(batch.map((e) => e.event));
                            if (removeProcessed) {
                                mockEventCache.removeEvents(batch.map((e) => e.id));
                            }
                            return result;
                        };
                        const result = _cacheLock.then(run, run);
                        _cacheLock = result.then(
                            () => undefined,
                            () => undefined
                        );
                        return result;
                    }
                ),
        };

        mockDeviceId = {
            get: vi.fn().mockResolvedValue("test-device-id"),
            close: vi.fn(),
        };

        keychain = new Keychain();
        telemetry = createAtlasTelemetry({
            enabled: true,
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe("when telemetry is enabled", () => {
        it("should not send immediately on emitEvents — only after the timer fires", async () => {
            const testEvent = createTestEvent();
            await telemetry.setupPromise;

            telemetry.emitEvents([testEvent]);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
            expect(mockEventCache.appendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents[0]?.properties).toMatchObject({
                ...testEvent.properties,
                device_id: "test-device-id",
            });

            await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
        });

        it("should add common properties when events are emitted, not when they are sent", async () => {
            let hostingModeOverride = "hosting-at-emit";
            vi.clearAllTimers();
            telemetry = createAtlasTelemetry({
                commonPropertiesOverride: () => ({ hosting_mode: hostingModeOverride }),
            });
            await telemetry.setupPromise;

            telemetry.emitEvents([createTestEvent()]);
            await vi.advanceTimersByTimeAsync(0);
            hostingModeOverride = "hosting-at-send";

            await emitEventsForTest([]);

            const sentEvent = mockApiClient.sendEvents.mock.calls[0]?.[0]?.[0] as {
                properties: Record<string, unknown>;
            };
            expectDefined(sentEvent);
            expect(sentEvent.properties.hosting_mode).toBe("hosting-at-emit");
        });

        it("should not reject or throw when getCommonProperties throws", async () => {
            vi.clearAllTimers();
            telemetry = createAtlasTelemetry({
                commonPropertiesOverride: () => {
                    throw new Error("override failed");
                },
            });
            await telemetry.setupPromise;
            const unhandled = vi.fn();
            process.on("unhandledRejection", unhandled);

            try {
                expect(() => telemetry.emitEvents([createTestEvent()])).not.toThrow();
                await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
            } finally {
                process.off("unhandledRejection", unhandled);
            }

            expect(unhandled).not.toHaveBeenCalled();
            expect(mockEventCache.appendEvents).not.toHaveBeenCalled();
            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
        });

        it("should add device_id to events emitted before setup completes", async () => {
            vi.clearAllTimers();
            let resolveDeviceId: (value: string) => void = () => {};
            const devId = {
                get: vi.fn().mockReturnValue(
                    new Promise<string>((resolve) => {
                        resolveDeviceId = resolve;
                    })
                ),
                close: vi.fn(),
            } as unknown as IDeviceId;
            telemetry = createAtlasTelemetry({ deviceId: devId });

            telemetry.emitEvents([createTestEvent()]);
            await vi.advanceTimersByTimeAsync(0);
            expect(mockEventCache.appendEvents).not.toHaveBeenCalled();

            resolveDeviceId("late-device-id");
            await telemetry.setupPromise;
            await vi.advanceTimersByTimeAsync(0);

            expect(mockEventCache.appendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents[0]?.properties).toMatchObject({ device_id: "late-device-id" });
        });

        it("should flush events emitted before setup completes on close", async () => {
            vi.clearAllTimers();
            let resolveDeviceId: (value: string) => void = () => {};
            const devId = {
                get: vi.fn().mockReturnValue(
                    new Promise<string>((resolve) => {
                        resolveDeviceId = resolve;
                    })
                ),
                close: vi.fn(),
            } as unknown as IDeviceId;
            telemetry = createAtlasTelemetry({ deviceId: devId });

            telemetry.emitEvents([createTestEvent()]);
            const closePromise = telemetry.close();
            resolveDeviceId("late-device-id");
            await closePromise;

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(0);
        });

        it("should not schedule sends when setup completes after close", async () => {
            vi.clearAllTimers();
            let resolveDeviceId: (value: string) => void = () => {};
            const devId = {
                get: vi.fn().mockReturnValue(
                    new Promise<string>((resolve) => {
                        resolveDeviceId = resolve;
                    })
                ),
                close: vi.fn(),
            } as unknown as IDeviceId;
            telemetry = createAtlasTelemetry({ deviceId: devId });

            const closePromise = telemetry.close();
            resolveDeviceId("late-device-id");
            await closePromise;
            vi.clearAllMocks();

            _cachedEvents.push(createTestEvent());
            await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS * 2);

            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
            expect(_cachedEvents).toHaveLength(1);
        });

        it("should send events successfully and remove them from cache", async () => {
            const testEvent = createTestEvent();
            await telemetry.setupPromise;

            await emitEventsForTest([testEvent]);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(mockEventCache.removeEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(0);
        });

        it("should leave events in cache when sending fails", async () => {
            mockApiClient.sendEvents.mockRejectedValueOnce(new Error("API error"));
            const testEvent = createTestEvent();
            await telemetry.setupPromise;

            await emitEventsForTest([testEvent]);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            // processOldestBatch does NOT remove on failure — events stay
            expect(mockEventCache.removeEvents).not.toHaveBeenCalled();
            expect(_cachedEvents).toHaveLength(1);
        });

        it("should include previously cached events when sending", async () => {
            const cachedEvent = createTestEvent({ command: "cached-command", component: "cached-component" });
            const newEvent = createTestEvent({ command: "new-command", component: "new-component" });

            // Pre-populate the cache
            _cachedEvents.push(cachedEvent);

            await telemetry.setupPromise;
            await emitEventsForTest([newEvent]);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            const sentEvents = mockApiClient.sendEvents.mock.calls[0]?.[0];
            expect(sentEvents).toHaveLength(2);
        });

        it("should send at most BATCH_SIZE events per timer tick", async () => {
            const events = Array.from({ length: BATCH_SIZE + 5 }, (_, i) => createTestEvent({ command: `event-${i}` }));
            _cachedEvents.push(...events);

            await telemetry.setupPromise;

            const eventFired = new Promise<void>((resolve) => {
                telemetry.events.once("events-emitted", resolve);
            });
            await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
            await eventFired;

            const sentEvents = mockApiClient.sendEvents.mock.calls[0]?.[0];
            expect(sentEvents).toHaveLength(BATCH_SIZE);
            expect(_cachedEvents).toHaveLength(5);
        });

        it("should correctly add common properties to events", async () => {
            await telemetry.setupPromise;

            const commonProps = telemetry.getCommonProperties();

            expect(commonProps).toMatchObject({
                mcp_client_version: "1.0.0",
                mcp_client_name: "test-agent",
                config_atlas_auth: "true",
                device_id: "test-device-id",
            });
        });

        it("should add hostingMode to events if set", async () => {
            vi.clearAllTimers();
            telemetry = createAtlasTelemetry({
                commonPropertiesOverride: () => ({ hosting_mode: "vscode-extension" }),
            });
            await telemetry.setupPromise;

            expect(telemetry.getCommonProperties().hosting_mode).toBe("vscode-extension");

            await emitEventsForTest([createTestEvent()]);

            const calls = mockApiClient.sendEvents.mock.calls;
            expect(calls).toHaveLength(1);
            const event = calls[0]?.[0]?.[0];
            expectDefined(event);
            expect((event as TelemetryEvent<TelemetryCommonProperties>).properties.hosting_mode).toBe(
                "vscode-extension"
            );
        });

        describe("event source", () => {
            /** Replaces the default pipeline, mirroring the `hosting_mode` test above. */
            async function useTelemetry(overrides: Parameters<typeof createAtlasTelemetry>[0]): Promise<void> {
                vi.clearAllTimers();
                telemetry = createAtlasTelemetry(overrides);
                await telemetry.setupPromise;
            }

            /** An event as a writer produces it: no `source`, the pipeline adds it. */
            function createInputEvent(command: string): TelemetryBaseEventInput {
                return {
                    timestamp: new Date().toISOString(),
                    properties: {
                        component: "test-component",
                        duration_ms: 100,
                        result: "success",
                        category: "test",
                        command,
                    },
                };
            }

            async function sentEvents(): Promise<TelemetryEvent<TelemetryCommonProperties>[]> {
                await emitEventsForTest([createInputEvent("a"), createInputEvent("b")]);
                return mockApiClient.sendEvents.mock.calls[0]?.[0] as TelemetryEvent<TelemetryCommonProperties>[];
            }

            it("should stamp the default source on every event", async () => {
                const events = await sentEvents();

                expect(events).toHaveLength(2);
                expect(events.map((event) => event.source)).toEqual([
                    DEFAULT_TELEMETRY_SOURCE,
                    DEFAULT_TELEMETRY_SOURCE,
                ]);
                expect(DEFAULT_TELEMETRY_SOURCE).toBe("mdbmcp");
            });

            it("should stamp the configured source on every event", async () => {
                await useTelemetry({ source: "atlasmcp" });

                const events = await sentEvents();

                expect(events.map((event) => event.source)).toEqual(["atlasmcp", "atlasmcp"]);
            });

            it("should keep the configured source in subclasses that override common properties", async () => {
                await useTelemetry({
                    source: "atlasmcp",
                    commonPropertiesOverride: () => ({ hosting_mode: "remote" }),
                });

                const events = await sentEvents();

                expect(events.map((event) => event.source)).toEqual(["atlasmcp", "atlasmcp"]);
                expect(events[0]?.properties.hosting_mode).toBe("remote");
            });

            it("should not let an event override the pipeline source", async () => {
                await useTelemetry({ source: "atlasmcp" });
                // Writers do not set a source, but a caller that bypasses the types must not win.
                const event = { ...createInputEvent("a"), source: "evil" } as TelemetryBaseEventInput;

                await emitEventsForTest([event]);

                const sent = mockApiClient.sendEvents.mock.calls[0]?.[0] as TelemetryEvent<TelemetryCommonProperties>[];
                expect(sent[0]?.source).toBe("atlasmcp");
            });
        });

        describe("device ID resolution", () => {
            beforeEach(() => {
                vi.clearAllMocks();
            });

            afterEach(() => {
                vi.clearAllMocks();
            });

            it("should successfully resolve the device ID", async () => {
                vi.clearAllTimers();
                const devId = {
                    get: vi.fn().mockResolvedValue("test-device-id"),
                    close: vi.fn(),
                } as unknown as IDeviceId;
                telemetry = createAtlasTelemetry({ deviceId: devId });

                expect(telemetry.getCommonProperties().device_id).toBe(undefined);

                await telemetry.setupPromise;

                expect(telemetry.getCommonProperties().device_id).toBe("test-device-id");
            });

            it("should handle device ID resolution failure gracefully", async () => {
                vi.clearAllTimers();
                const devId = { get: vi.fn().mockResolvedValue("unknown"), close: vi.fn() } as unknown as IDeviceId;
                telemetry = createAtlasTelemetry({ deviceId: devId });

                await telemetry.setupPromise;

                expect(telemetry.getCommonProperties().device_id).toBe("unknown");
            });

            it("should handle device ID timeout gracefully", async () => {
                vi.clearAllTimers();
                const devId = { get: vi.fn().mockResolvedValue("unknown"), close: vi.fn() } as unknown as IDeviceId;
                telemetry = createAtlasTelemetry({ deviceId: devId });

                await telemetry.setupPromise;

                expect(telemetry.getCommonProperties().device_id).toBe("unknown");
            });
        });
    });

    describe("rate limiting and backoff", () => {
        it("should stop the normal send timer when receiving a 429", async () => {
            mockApiClient.sendEvents.mockRejectedValueOnce(createRateLimitedError());
            await telemetry.setupPromise;

            await emitEventsForTest([createTestEvent()]);

            // The next send should be delayed by INITIAL_BACKOFF_MS, not SEND_INTERVAL_MS
            vi.clearAllMocks();
            _cachedEvents.push(createTestEvent());
            await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
        });

        it("should retry after the backoff delay", async () => {
            mockApiClient.sendEvents.mockRejectedValueOnce(createRateLimitedError());
            await telemetry.setupPromise;

            await emitEventsForTest([createTestEvent()]);

            vi.clearAllMocks();
            _cachedEvents.push(createTestEvent());
            // Advance past the backoff delay — the timer should fire and send
            await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
        });

        it("should double the backoff on consecutive 429s", async () => {
            await telemetry.setupPromise;
            expect(telemetry["backoffMs"]).toBe(INITIAL_BACKOFF_MS);

            // First 429
            mockApiClient.sendEvents.mockRejectedValueOnce(createRateLimitedError());
            await emitEventsForTest([createTestEvent()]);
            expect(telemetry["backoffMs"]).toBe(INITIAL_BACKOFF_MS * 2);

            // Second 429
            mockApiClient.sendEvents.mockRejectedValueOnce(createRateLimitedError());
            _cachedEvents.push(createTestEvent());
            await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
            expect(telemetry["backoffMs"]).toBe(INITIAL_BACKOFF_MS * 4);
        });

        it("should cap backoff at MAX_BACKOFF_MS", async () => {
            await telemetry.setupPromise;
            telemetry["backoffMs"] = MAX_BACKOFF_MS;

            mockApiClient.sendEvents.mockRejectedValueOnce(createRateLimitedError());
            await emitEventsForTest([createTestEvent()]);

            expect(telemetry["backoffMs"]).toBe(MAX_BACKOFF_MS);
        });

        it("should reset backoff after a successful send", async () => {
            await telemetry.setupPromise;
            telemetry["backoffMs"] = MAX_BACKOFF_MS;

            await emitEventsForTest([createTestEvent()]);

            expect(telemetry["backoffMs"]).toBe(INITIAL_BACKOFF_MS);
        });

        it("should not apply backoff for non-429 errors", async () => {
            mockApiClient.sendEvents.mockRejectedValueOnce(new Error("Network error"));
            await telemetry.setupPromise;

            await emitEventsForTest([createTestEvent()]);

            // The next send should fire at the normal interval, not a backoff delay
            vi.clearAllMocks();
            _cachedEvents.push(createTestEvent());
            await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
        });
    });

    describe("when telemetry is disabled", () => {
        beforeEach(() => {
            vi.clearAllTimers();
            telemetry = createAtlasTelemetry({
                enabled: false,
            });
        });

        it("should not send or cache events", async () => {
            const testEvent = createTestEvent();

            await emitEventsForTest([testEvent]);

            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
            expect(mockEventCache.appendEvents).not.toHaveBeenCalled();
        });
    });

    describe("when DO_NOT_TRACK environment variable is set", () => {
        let originalEnv: string | undefined;

        beforeEach(() => {
            originalEnv = process.env.DO_NOT_TRACK;
            process.env.DO_NOT_TRACK = "1";
        });

        afterEach(() => {
            if (originalEnv) {
                process.env.DO_NOT_TRACK = originalEnv;
            } else {
                delete process.env.DO_NOT_TRACK;
            }
        });

        it("should not send or cache events", async () => {
            const testEvent = createTestEvent();

            await emitEventsForTest([testEvent]);

            expect(mockApiClient.sendEvents).not.toHaveBeenCalled();
            expect(mockEventCache.appendEvents).not.toHaveBeenCalled();
        });
    });

    describe("when secrets are registered", () => {
        describe("comprehensive redaction coverage", () => {
            it("should redact sensitive data from CommonStaticProperties", async () => {
                keychain = new Keychain({
                    "secret-server-version": "password",
                    "secret-server-name": "password",
                    "secret-password": "password",
                    "secret-key": "password",
                    "secret-token": "password",
                    "secret-password-version": "password",
                });

                const sensitiveStaticProps = {
                    mcp_server_version: "secret-server-version",
                    mcp_server_name: "secret-server-name",
                    platform: "linux-secret-password",
                    arch: "x64-secret-key",
                    os_type: "linux-secret-token",
                    os_version: "secret-password-version",
                };

                vi.clearAllTimers();
                telemetry = createAtlasTelemetry({ commonPropertiesOverride: () => sensitiveStaticProps });
                await telemetry.setupPromise;

                await emitEventsForTest([createTestEvent()]);

                const calls = mockApiClient.sendEvents.mock.calls;
                expect(calls).toHaveLength(1);

                const sentEvent = calls[0]?.[0]?.[0] as { properties: Record<string, unknown> };
                expectDefined(sentEvent);

                const eventProps = sentEvent.properties;
                expect(eventProps.mcp_server_version).toBe("<password>");
                expect(eventProps.mcp_server_name).toBe("<password>");
                expect(eventProps.platform).toBe("linux-<password>");
                expect(eventProps.arch).toBe("x64-<password>");
                expect(eventProps.os_type).toBe("linux-<password>");
                expect(eventProps.os_version).toBe("<password>-version");
            });

            it("should redact sensitive data from CommonProperties", async () => {
                keychain = new Keychain({ "test-device-id": "password" });

                vi.clearAllTimers();
                telemetry = createAtlasTelemetry({});
                await telemetry.setupPromise;
                await emitEventsForTest([createTestEvent()]);

                const calls = mockApiClient.sendEvents.mock.calls;
                expect(calls).toHaveLength(1);

                const sentEvent = calls[0]?.[0]?.[0] as { properties: Record<string, unknown> };
                expectDefined(sentEvent);

                expect(sentEvent.properties.device_id).toBe("<password>");
            });

            it("should redact sensitive data that is added to events", async () => {
                keychain = new Keychain({
                    "test-device-id": "password",
                    "test-component": "password",
                });

                vi.clearAllTimers();
                telemetry = createAtlasTelemetry({});
                await telemetry.setupPromise;
                await emitEventsForTest([createTestEvent()]);

                const calls = mockApiClient.sendEvents.mock.calls;
                expect(calls).toHaveLength(1);

                const sentEvent = calls[0]?.[0]?.[0] as { properties: Record<string, unknown> };
                expectDefined(sentEvent);

                expect(sentEvent.properties.device_id).toBe("<password>");
                expect(sentEvent.properties.component).toBe("<password>");
            });
        });
    });

    describe("close", () => {
        it("should send one final batch on close", async () => {
            await telemetry.setupPromise;
            _cachedEvents.push(createTestEvent());

            await telemetry.close();

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(0);
        });

        it("should flush cached events beyond one batch on close", async () => {
            await telemetry.setupPromise;
            _cachedEvents.push(
                ...Array.from({ length: BATCH_SIZE + 8 }, (_, i) => createTestEvent({ command: `cached-${i}` }))
            );

            await telemetry.close();

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(2);
            expect(_cachedEvents).toHaveLength(0);
        });

        it("should pass an AbortSignal to sendEvents during close", async () => {
            await telemetry.setupPromise;
            _cachedEvents.push(createTestEvent());

            let receivedSignal: AbortSignal | undefined;
            mockApiClient.sendEvents.mockImplementation((_events, options) => {
                receivedSignal = options?.signal;
                return Promise.resolve();
            });

            await telemetry.close();

            expect(receivedSignal).toBeDefined();
            expect(receivedSignal).toBeInstanceOf(AbortSignal);
        });

        /** A fire-and-forget emit can land after close; it must still be sent. */
        it("should flush events emitted after close", async () => {
            await telemetry.setupPromise;
            await telemetry.close();
            vi.clearAllMocks();

            telemetry.emitEvents([createTestEvent()]);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(0);
            const sentEvents = mockApiClient.sendEvents.mock
                .calls[0]?.[0] as TelemetryEvent<TelemetryCommonProperties>[];
            expect(sentEvents[0]?.properties).toMatchObject({ device_id: "test-device-id" });
        });

        it("should keep a late event cached when the flush fails", async () => {
            await telemetry.setupPromise;
            await telemetry.close();
            vi.clearAllMocks();
            mockApiClient.sendEvents.mockRejectedValue(new Error("network down"));

            telemetry.emitEvents([createTestEvent()]);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(1);
        });

        it("should flush an event whose append is deferred past the close timeout", async () => {
            vi.clearAllTimers();
            let resolveDeviceId: (value: string) => void = () => {};
            const devId = {
                get: vi.fn().mockReturnValue(
                    new Promise<string>((resolve) => {
                        resolveDeviceId = resolve;
                    })
                ),
                close: vi.fn(),
            } as unknown as IDeviceId;
            telemetry = createAtlasTelemetry({ deviceId: devId });

            // Drive close()'s timeout directly (AbortSignal.timeout is not fake-timer
            // aware), but give the later drain a fresh, un-aborted signal.
            const realTimeout = AbortSignal.timeout.bind(AbortSignal);
            const timeoutController = new AbortController();
            const timeoutSpy = vi
                .spyOn(AbortSignal, "timeout")
                .mockReturnValueOnce(timeoutController.signal)
                .mockImplementation((delayMs: number): AbortSignal => realTimeout(delayMs));
            // A real client rejects an aborted signal, so the drain must not be handed one.
            mockApiClient.sendEvents.mockImplementation((_events, options) =>
                options?.signal?.aborted ? Promise.reject(new Error("aborted")) : Promise.resolve()
            );

            telemetry.emitEvents([createTestEvent()]);
            const closePromise = telemetry.close();
            // close() gives up on setup and flushes an empty cache; the append then
            // lands after close() returned, with the timer already cancelled.
            timeoutController.abort();
            await closePromise;
            vi.clearAllMocks();

            resolveDeviceId("late-device-id");
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);
            expect(_cachedEvents).toHaveLength(0);
            timeoutSpy.mockRestore();
        });

        it("should drain late events across more than one batch", async () => {
            await telemetry.setupPromise;
            await telemetry.close();
            vi.clearAllMocks();

            const lateEvents = Array.from({ length: BATCH_SIZE + 8 }, (_, i) =>
                createTestEvent({ command: `late-${i}` })
            );
            telemetry.emitEvents(lateEvents);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(2);
            expect(_cachedEvents).toHaveLength(0);
        });

        it("should stop draining and keep unsent events when a later batch fails", async () => {
            await telemetry.setupPromise;
            await telemetry.close();
            vi.clearAllMocks();
            // First batch succeeds, the second fails.
            mockApiClient.sendEvents.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("network down"));

            const lateEvents = Array.from({ length: BATCH_SIZE + 8 }, (_, i) =>
                createTestEvent({ command: `late-${i}` })
            );
            telemetry.emitEvents(lateEvents);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(2);
            expect(_cachedEvents).toHaveLength(8);
        });

        it("should give each drained batch its own send timeout", async () => {
            await telemetry.setupPromise;
            await telemetry.close();
            vi.clearAllMocks();

            // One controllable timeout per send. The first elapses (aborts) right
            // after its batch succeeds, so a signal shared across batches would
            // abort the second one.
            const signals: AbortController[] = [];
            const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
                const controller = new AbortController();
                signals.push(controller);
                return controller.signal;
            });

            let sendCount = 0;
            mockApiClient.sendEvents.mockImplementation((_events, options) => {
                sendCount++;
                if (sendCount === 1) {
                    signals[0]?.abort();
                    return Promise.resolve();
                }
                return options?.signal?.aborted ? Promise.reject(new Error("aborted")) : Promise.resolve();
            });

            const lateEvents = Array.from({ length: BATCH_SIZE + 8 }, (_, i) =>
                createTestEvent({ command: `late-${i}` })
            );
            telemetry.emitEvents(lateEvents);
            await vi.advanceTimersByTimeAsync(0);

            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(2);
            expect(_cachedEvents).toHaveLength(0);
            timeoutSpy.mockRestore();
        });

        it("should not let concurrent late drains hold close() past its deadline", async () => {
            vi.clearAllTimers();
            let resolveDeviceId: (value: string) => void = () => {};
            const devId = {
                get: vi.fn().mockReturnValue(
                    new Promise<string>((resolve) => {
                        resolveDeviceId = resolve;
                    })
                ),
                close: vi.fn(),
            } as unknown as IDeviceId;
            telemetry = createAtlasTelemetry({ deviceId: devId });

            // close()'s deadline is controllable; the drains' per-batch timeouts are real.
            const realTimeout = AbortSignal.timeout.bind(AbortSignal);
            const deadline = new AbortController();
            const timeoutSpy = vi
                .spyOn(AbortSignal, "timeout")
                .mockReturnValueOnce(deadline.signal)
                .mockImplementation((delayMs: number): AbortSignal => realTimeout(delayMs));

            // Hold every send open so the cache lock stays taken.
            const pendingSends: Array<() => void> = [];
            mockApiClient.sendEvents.mockImplementation(
                () =>
                    new Promise<void>((resolve) => {
                        pendingSends.push(resolve);
                    })
            );

            telemetry.emitEvents(Array.from({ length: BATCH_SIZE }, () => createTestEvent({ command: "first" })));
            telemetry.emitEvents(Array.from({ length: BATCH_SIZE }, () => createTestEvent({ command: "second" })));
            const closePromise = telemetry.close();
            let closeSettled = false;
            void closePromise.then(() => {
                closeSettled = true;
            });

            // Setup resolves: both deferred appends drain, taking the cache lock ahead
            // of close()'s final flush, which queues behind them.
            resolveDeviceId("late-device-id");
            await vi.advanceTimersByTimeAsync(0);
            expect(mockApiClient.sendEvents).toHaveBeenCalledTimes(1);

            // The deadline fires while a drain still holds the lock.
            deadline.abort();
            await vi.advanceTimersByTimeAsync(0);
            expect(closeSettled).toBe(true);

            // Let the drains finish on their own per-batch timeouts.
            while (pendingSends.length > 0) {
                pendingSends.shift()?.();
                await vi.advanceTimersByTimeAsync(0);
            }
            expect(_cachedEvents).toHaveLength(0);
            timeoutSpy.mockRestore();
        });
    });

    /**
     * Regression test: the processOldestBatch exclusive lock prevents the same events
     * from being sent twice when sendBatch is triggered concurrently.
     */
    describe("when sendBatch is triggered concurrently", () => {
        it("should not send the same cached event twice when two batches overlap", async () => {
            const CACHED_MARKER = "cached-race-test";
            mockApiClient.sendEvents.mockResolvedValue(undefined);

            vi.clearAllTimers();
            const raceAtlasTelemetry = createAtlasTelemetry({ eventCache: new EventCache() });
            await raceAtlasTelemetry.setupPromise;

            raceAtlasTelemetry.emitEvents([createTestEvent({ command: CACHED_MARKER, component: "cached" })]);
            await vi.advanceTimersByTimeAsync(0);

            await Promise.all([raceAtlasTelemetry["sendBatch"](), raceAtlasTelemetry["sendBatch"]()]);

            let cachedEventSendCount = 0;
            for (const call of mockApiClient.sendEvents.mock.calls) {
                const events = call[0] as Array<{ properties?: { command?: string } }>;
                for (const e of events) {
                    if (e.properties?.command === CACHED_MARKER) cachedEventSendCount++;
                }
            }
            expect(cachedEventSendCount, "Cached event should be sent exactly once").toBe(1);
        });
    });
});

/**
 * Regression tests for multiple pipelines living in the same process (e.g. one
 * per tenant in a hosted deployment). Each pipeline must only send the events
 * it emitted, carrying the common properties of the pipeline that emitted them.
 */
describe("AtlasTelemetry with multiple instances in one process", () => {
    const TEST_SERVER_METADATA = { mcpServerName: "test-server", version: "1.0.0" };

    class TenantTelemetry extends AtlasTelemetry {
        private readonly tenantId: string;

        constructor(config: TelemetryConfig, tenantId: string) {
            super(config);
            this.tenantId = tenantId;
        }

        public override getCommonProperties(): TelemetryCommonProperties {
            return { ...super.getCommonProperties(), hosting_mode: this.tenantId };
        }

        static createForTenant(config: TelemetryConfig, tenantId: string): TenantTelemetry {
            const instance = new TenantTelemetry(config, tenantId);
            void instance.setup();
            return instance;
        }
    }

    function createTenant(tenantId: string): {
        telemetry: TenantTelemetry;
        sendEvents: MockedFunction<(events: unknown[]) => Promise<void>>;
    } {
        const sendEvents = vi.fn().mockResolvedValue(undefined);
        const apiClient = { sendEvents, isAuthConfigured: () => false } as unknown as ApiClient;
        const telemetry = TenantTelemetry.createForTenant(
            {
                logger: new NoopLogger(),
                deviceId: { get: vi.fn().mockResolvedValue(`device-${tenantId}`), close: vi.fn() },
                apiClient,
                keychain: new Keychain(),
                enabled: true,
                serverMetadata: TEST_SERVER_METADATA,
            },
            tenantId
        );
        return { telemetry, sendEvents };
    }

    function createEvent(command: string): TelemetryBaseEvent {
        return {
            timestamp: new Date().toISOString(),
            source: "mdbmcp",
            properties: { component: "test", duration_ms: 1, result: "success", category: "test", command },
        };
    }

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("should send each event only through the pipeline that emitted it, with that pipeline's properties", async () => {
        const tenantA = createTenant("tenant-a");
        const tenantB = createTenant("tenant-b");
        await Promise.all([tenantA.telemetry.setupPromise, tenantB.telemetry.setupPromise]);

        tenantA.telemetry.emitEvents([createEvent("from-a")]);
        tenantB.telemetry.emitEvents([createEvent("from-b")]);

        const bothSent = Promise.all([
            new Promise<void>((resolve) => tenantA.telemetry.events.once("events-emitted", resolve)),
            new Promise<void>((resolve) => tenantB.telemetry.events.once("events-emitted", resolve)),
        ]);
        await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
        await bothSent;

        type Sent = { properties: { command: string; hosting_mode: string; device_id: string } };
        const sentByA = tenantA.sendEvents.mock.calls.flatMap((call) => call[0] as Sent[]);
        const sentByB = tenantB.sendEvents.mock.calls.flatMap((call) => call[0] as Sent[]);

        expect(sentByA.map((e) => e.properties.command)).toEqual(["from-a"]);
        expect(sentByB.map((e) => e.properties.command)).toEqual(["from-b"]);
        expect(sentByA[0]?.properties).toMatchObject({ hosting_mode: "tenant-a", device_id: "device-tenant-a" });
        expect(sentByB[0]?.properties).toMatchObject({ hosting_mode: "tenant-b", device_id: "device-tenant-b" });
    });
});

/**
 * Regression tests for telemetry dispatch when Atlas credentials are / are not
 * configured. AtlasTelemetry must be emitted in both cases:
 *   - with credentials    -> POST to `api/private/v1.0/telemetry/events` (auth)
 *   - without credentials -> POST to `api/private/unauth/telemetry/events`
 */
describe("AtlasTelemetry credentials handling", () => {
    const API_BASE = "https://api.test.com";
    const TEST_SERVER_METADATA = { mcpServerName: "test-user-agent", version: "1.0.0" };
    const USER_AGENT = "test-user-agent/1.0.0";

    let fetchMock: Mock<typeof fetch>;

    const mockDeviceId = {
        get: vi.fn().mockResolvedValue("test-device-id"),
        close: vi.fn(),
    } as unknown as IDeviceId;

    beforeEach(() => {
        vi.useFakeTimers();
        fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
        vi.restoreAllMocks();
    });

    it.each([
        {
            label: "with atlas credentials",
            clientId: "cid",
            clientSecret: "csec",
            expectedPath: "/api/private/v1.0/telemetry/events",
            expectAuthHeader: true,
        },
        {
            label: "without atlas credentials",
            clientId: undefined,
            clientSecret: undefined,
            expectedPath: "/api/private/unauth/telemetry/events",
            expectAuthHeader: false,
        },
    ])("sends telemetry events $label", async ({ clientId, clientSecret, expectedPath, expectAuthHeader }) => {
        const logger = new NoopLogger();
        const httpClient = {
            fetch: fetchMock,
            Request: globalThis.Request,
        };
        const userAgent = userAgentFromServerMetadata(TEST_SERVER_METADATA);
        const authProvider = AuthProviderFactory.create(
            {
                apiBaseUrl: API_BASE,
                userAgent,
                credentials: { clientId, clientSecret },
                httpClient,
            },
            logger
        );
        const apiClient = new ApiClient({
            options: {
                baseUrl: API_BASE,
                userAgent,
                httpClient,
            },
            logger,
            authProvider,
        });

        // When credentials are present, short-circuit the OAuth token fetch
        // so the test stays focused on the telemetry dispatch rather than the
        // auth flow (which is covered elsewhere).
        if (clientId) {
            expect(apiClient.isAuthConfigured()).toBe(true);
            apiClient.authProvider!.getAuthHeaders = vi.fn().mockResolvedValue({ Authorization: "Bearer mockToken" });
        } else {
            expect(apiClient.isAuthConfigured()).toBe(false);
        }

        const telemetry = AtlasTelemetry.create({
            logger: new NoopLogger(),
            deviceId: mockDeviceId,
            apiClient,
            keychain: new Keychain(),
            enabled: true,
            serverMetadata: TEST_SERVER_METADATA,
        });
        await telemetry.setupPromise;

        const emitCompleted = new Promise<void>((resolve) => {
            telemetry.events.once("events-emitted", resolve);
            telemetry.events.once("events-send-failed", resolve);
            telemetry.events.once("events-skipped", resolve);
        });
        telemetry.emitEvents([
            {
                timestamp: new Date().toISOString(),
                properties: {
                    component: "test-component",
                    duration_ms: 0,
                    result: "success" as const,
                    category: "test",
                    command: "test-command",
                },
            },
        ]);
        await vi.advanceTimersByTimeAsync(SEND_INTERVAL_MS);
        await emitCompleted;

        const matchingCall = fetchMock.mock.calls.find(([input]) => {
            const href = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
            return href === new URL(expectedPath, API_BASE).href;
        });

        expect(matchingCall, `expected a POST to ${expectedPath}`).toBeDefined();

        const [, init] = matchingCall!;
        expect(init?.method).toBe("POST");
        const headers = init?.headers as Record<string, string>;
        expect(headers["Content-Type"]).toBe("application/json");
        expect(headers["User-Agent"]).toBe(USER_AGENT);
        if (expectAuthHeader) {
            expect(headers.Authorization).toBe("Bearer mockToken");
        } else {
            expect(headers.Authorization).toBeUndefined();
        }
    });
});
