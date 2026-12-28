import { describe, it, expect, afterEach } from "vitest";
import { MonitoringServer } from "@mongodb-js/mcp-http-runners";
import { NoopLogger } from "@mongodb-js/mcp-core";
import { PrometheusMetrics, createDefaultMetrics } from "@mongodb-js/mcp-metrics";

describe("MonitoringServer", () => {
    let server: MonitoringServer | undefined;
    const logger = new NoopLogger();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const metrics = new PrometheusMetrics<any>({ definitions: createDefaultMetrics() });

    afterEach(async () => {
        await server?.stop();
        server = undefined;
    });

    describe("start", () => {
        it("starts the server and makes it reachable", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await server.start();

            const address = server.serverAddress;
            expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

            // Verify the server is actually running by making a request
            const response = await fetch(`${address}/health`);
            expect(response.status).toBe(200);
        });

        it("brackets IPv6 addresses in serverAddress", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "::1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await server.start();

            const address = server.serverAddress;
            expect(address).toMatch(/^http:\/\/\[::1\]:\d+$/);
            expect(() => new URL(address)).not.toThrow();

            const response = await fetch(`${address}/health`);
            expect(response.status).toBe(200);
        });

        it("exposes health endpoint when health-check feature is enabled", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await server.start();

            const response = await fetch(`${server.serverAddress}/health`);
            expect(response.status).toBe(200);
            expect(response.headers.get("cache-control")).toBe("no-store");
            const body = (await response.json()) as {
                status: string;
                version: string;
                uptimeSeconds: number;
                timestamp: string;
            };
            // status remains "ok" for backward compatibility with existing probes
            expect(body.status).toBe("ok");
            expect(typeof body.version).toBe("string");
            expect(typeof body.uptimeSeconds).toBe("number");
            expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
            // timestamp is a valid ISO date string
            expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
        });

        it("does not expose health endpoint when health-check feature is disabled", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["metrics"], // Only metrics, no health-check
                },
                logger,
                metrics,
            });

            await server.start();

            const response = await fetch(`${server.serverAddress}/health`);
            expect(response.status).toBe(404);
        });

        it("exposes metrics endpoint when metrics feature is enabled", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["metrics"],
                },
                logger,
                metrics,
            });

            await server.start();

            const response = await fetch(`${server.serverAddress}/metrics`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toMatch(/^text\/plain/);

            const body = await response.text();
            // Should contain Prometheus metrics from the default metrics
            expect(body).toContain("# HELP");
        });

        it("exposes metrics endpoint when process-metrics is the only feature", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["process-metrics"],
                },
                logger,
                metrics: new PrometheusMetrics({
                    definitions: createDefaultMetrics(),
                    collectProcessMetrics: true,
                }),
            });

            await server.start();

            const response = await fetch(`${server.serverAddress}/metrics`);
            expect(response.status).toBe(200);
            expect(await response.text()).toMatch(/^# TYPE process_/m);
        });

        it("does not expose metrics endpoint when metrics feature is disabled", async () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"], // Only health-check, no metrics
                },
                logger,
                metrics,
            });

            await server.start();

            const response = await fetch(`${server.serverAddress}/metrics`);
            expect(response.status).toBe(404);
        });
    });

    describe("stop", () => {
        it("stops the server gracefully", async () => {
            const localServer = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await localServer.start();
            const address = localServer.serverAddress;

            // Verify server is running
            const responseBefore = await fetch(`${address}/health`);
            expect(responseBefore.status).toBe(200);

            // Stop the server
            await localServer.stop();

            // After stopping, the server should not respond
            await expect(fetch(`${address}/health`)).rejects.toThrow();
        });

        it("calling stop multiple times throws on second call", async () => {
            const localServer = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await localServer.start();
            await localServer.stop();

            // Second call throws because Express server.close() throws when already closed
            await expect(localServer.stop()).rejects.toThrow("Server is not running");
        });

        it("is safe to call stop when server was never started", async () => {
            const localServer = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            // Should not throw
            await expect(localServer.stop()).resolves.not.toThrow();
        });
    });

    describe("serverAddress", () => {
        it("throws when server is not started", () => {
            server = new MonitoringServer({
                options: {
                    http: {
                        host: "127.0.0.1",
                        port: 0,
                    },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            expect(() => server!.serverAddress).toThrow("Server is not started yet");
        });
    });

    describe("dangerous host binding", () => {
        it("throws when binding to 0.0.0.0 without the opt-in", async () => {
            server = new MonitoringServer({
                options: {
                    http: { host: "0.0.0.0", port: 0 },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await expect(server.start()).rejects.toThrow(/non-loopback host "0.0.0.0"/);
        });

        it("starts on 0.0.0.0 when dangerousHostBinding is set", async () => {
            server = new MonitoringServer({
                options: {
                    http: { host: "0.0.0.0", port: 0, dangerousHostBinding: true },
                    features: ["health-check"],
                },
                logger,
                metrics,
            });

            await expect(server.start()).resolves.toBeUndefined();
        });
    });
});
