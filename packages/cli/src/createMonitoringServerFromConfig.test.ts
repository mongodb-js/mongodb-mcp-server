import { describe, expect, it, vi } from "vitest";
import { CompositeLogger } from "@mongodb-js/mcp-core";
import { PrometheusMetrics, createDefaultMetrics } from "@mongodb-js/mcp-metrics";
import { UserConfigSchema } from "./config/userConfig.js";

const mockMonitoringServer = vi.fn();

vi.mock("@mongodb-js/mcp-http-runners", () => ({
    MonitoringServer: class MockMonitoringServer {
        constructor(options: unknown) {
            mockMonitoringServer(options);
        }
    },
}));

import { createMonitoringServerFromConfig } from "./createMonitoringServerFromConfig.js";

describe("createMonitoringServerFromConfig", () => {
    const logger = new CompositeLogger({ loggers: [] });
    const metrics = new PrometheusMetrics({ definitions: createDefaultMetrics() });

    it("returns undefined when monitoring host or port is not configured", () => {
        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
        });

        expect(createMonitoringServerFromConfig({ config, logger, metrics })).toBeUndefined();
        expect(mockMonitoringServer).not.toHaveBeenCalled();
    });

    it("creates a MonitoringServer when host and port are configured", () => {
        mockMonitoringServer.mockClear();

        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerHost: "127.0.0.1",
            monitoringServerPort: 9090,
            monitoringServerFeatures: ["health-check", "metrics"],
        });

        const monitoringServer = createMonitoringServerFromConfig({ config, logger, metrics });

        expect(monitoringServer).toBeDefined();
        expect(mockMonitoringServer).toHaveBeenCalledWith({
            options: {
                http: {
                    host: "127.0.0.1",
                    port: 9090,
                    dangerousHostBinding: false,
                },
                features: ["health-check", "metrics"],
            },
            logger,
            metrics,
        });
    });

    it("passes the monitoring allowlists to the MonitoringServer", () => {
        mockMonitoringServer.mockClear();

        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerHost: "127.0.0.1",
            monitoringServerPort: 9090,
            monitoringServerAllowedHosts: "probe.internal,localhost",
            monitoringServerAllowedOrigins: ["dashboard.internal"],
            httpAllowedHosts: ["mcp.example.com"],
        });

        createMonitoringServerFromConfig({ config, logger, metrics });

        expect(mockMonitoringServer).toHaveBeenCalledWith(
            expect.objectContaining({
                options: expect.objectContaining({
                    http: expect.objectContaining({
                        allowedHosts: ["probe.internal", "localhost"],
                        allowedOrigins: ["dashboard.internal"],
                    }) as unknown,
                }) as unknown,
            })
        );
    });

    it("throws when only monitoringServerHost is configured", () => {
        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerHost: "127.0.0.1",
        });

        expect(() => createMonitoringServerFromConfig({ config, logger, metrics })).toThrow(
            "Both monitoringServerHost and monitoringServerPort must be defined"
        );
    });

    it("throws when only monitoringServerPort is configured", () => {
        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerPort: 9090,
        });

        expect(() => createMonitoringServerFromConfig({ config, logger, metrics })).toThrow(
            "Both monitoringServerHost and monitoringServerPort must be defined"
        );
    });

    it("creates a MonitoringServer from deprecated healthCheck host and port", () => {
        mockMonitoringServer.mockClear();

        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            healthCheckHost: "127.0.0.1",
            healthCheckPort: 9090,
        });

        const monitoringServer = createMonitoringServerFromConfig({ config, logger, metrics });

        expect(monitoringServer).toBeDefined();
        expect(mockMonitoringServer).toHaveBeenCalledWith({
            options: {
                http: {
                    host: "127.0.0.1",
                    port: 9090,
                    dangerousHostBinding: false,
                },
                features: ["health-check"],
            },
            logger,
            metrics,
        });
    });

    it("prefers monitoringServer config over deprecated healthCheck config", () => {
        mockMonitoringServer.mockClear();

        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerHost: "127.0.0.1",
            monitoringServerPort: 9090,
            healthCheckHost: "0.0.0.0",
            healthCheckPort: 8080,
        });

        const monitoringServer = createMonitoringServerFromConfig({ config, logger, metrics });

        expect(monitoringServer).toBeDefined();
        expect(mockMonitoringServer).toHaveBeenCalledWith({
            options: {
                http: {
                    host: "127.0.0.1",
                    port: 9090,
                    dangerousHostBinding: false,
                },
                features: ["health-check"],
            },
            logger,
            metrics,
        });
    });

    it("propagates dangerousHostBinding when enabled", () => {
        mockMonitoringServer.mockClear();

        const config = UserConfigSchema.parse({
            telemetry: "disabled",
            loggers: ["stderr"],
            monitoringServerHost: "0.0.0.0",
            monitoringServerPort: 9090,
            dangerousHostBinding: true,
        });

        const monitoringServer = createMonitoringServerFromConfig({ config, logger, metrics });

        expect(monitoringServer).toBeDefined();
        expect(mockMonitoringServer).toHaveBeenCalledWith({
            options: {
                http: {
                    host: "0.0.0.0",
                    port: 9090,
                    dangerousHostBinding: true,
                },
                features: ["health-check"],
            },
            logger,
            metrics,
        });
    });
});
