import { describe, it, expect } from "vitest";
import { resolveTimeWindow, summarizeMeasurements } from "./measurements.js";

const now = new Date("2026-01-01T12:00:00Z");
const HOUR = 3600 * 1000;

describe("resolveTimeWindow", () => {
    it("defaults to the last hour at PT1M", () => {
        expect(resolveTimeWindow({ now })).toEqual({
            start: "2026-01-01T11:00:00.000Z",
            end: "2026-01-01T12:00:00.000Z",
            granularity: "PT1M",
        });
    });

    it("accepts ISO 8601 periods", () => {
        const two = resolveTimeWindow({ period: "P2D", now });
        expect(new Date(two.end).getTime() - new Date(two.start).getTime()).toBe(48 * HOUR);
        expect(two.granularity).toBe("PT5M");
        expect(resolveTimeWindow({ period: "P30D", now }).granularity).toBe("PT1H");
        expect(resolveTimeWindow({ period: "P90D", now }).granularity).toBe("P1D");
        expect(resolveTimeWindow({ period: "PT6H", now }).granularity).toBe("PT1M");
    });

    it("accepts minute and combined periods", () => {
        const thirty = resolveTimeWindow({ period: "PT30M", now });
        expect(new Date(thirty.end).getTime() - new Date(thirty.start).getTime()).toBe(30 * 60 * 1000);
        const mixed = resolveTimeWindow({ period: "P1DT12H", now });
        expect(new Date(mixed.end).getTime() - new Date(mixed.start).getTime()).toBe(36 * HOUR);
    });

    it("picks granularity by window length", () => {
        const g = (hours: number): string =>
            resolveTimeWindow({ start: new Date(now.getTime() - hours * HOUR).toISOString(), now }).granularity;
        expect(g(6)).toBe("PT1M");
        expect(g(7)).toBe("PT5M");
        expect(g(48)).toBe("PT5M");
        expect(g(49)).toBe("PT1H");
        expect(g(62 * 24)).toBe("PT1H");
        expect(g(63 * 24)).toBe("P1D");
    });

    it("auto picks PT1H for a 1-hour window starting 30 days ago", () => {
        const start = new Date(now.getTime() - 30 * 24 * HOUR);
        const end = new Date(start.getTime() + HOUR);
        expect(resolveTimeWindow({ start: start.toISOString(), end: end.toISOString(), now }).granularity).toBe("PT1H");
    });

    it("auto picks P1D for a 1-hour window starting 90 days ago", () => {
        const start = new Date(now.getTime() - 90 * 24 * HOUR);
        const end = new Date(start.getTime() + HOUR);
        expect(resolveTimeWindow({ start: start.toISOString(), end: end.toISOString(), now }).granularity).toBe("P1D");
    });

    it("auto picks PT1H (not P1D) for exactly a 62-day window ending now", () => {
        expect(resolveTimeWindow({ period: "P62D", now }).granularity).toBe("PT1H");
    });

    it("throws for explicit PT1M on a window starting 3 days ago, naming granularity and start", () => {
        const start = new Date(now.getTime() - 3 * 24 * HOUR);
        const end = new Date(start.getTime() + HOUR);
        expect(() =>
            resolveTimeWindow({ start: start.toISOString(), end: end.toISOString(), granularity: "PT1M", now })
        ).toThrow(/granularity PT1M.*start.*PT1H/);
    });

    it("uses explicit start and end", () => {
        const w = resolveTimeWindow({ start: "2026-01-01T00:00:00Z", end: "2026-01-01T06:00:00Z", now });
        expect(w).toEqual({
            start: "2026-01-01T00:00:00.000Z",
            end: "2026-01-01T06:00:00.000Z",
            granularity: "PT1M",
        });
    });

    it("throws when start >= end", () => {
        expect(() => resolveTimeWindow({ start: "2026-01-01T12:00:00Z", end: "2026-01-01T11:00:00Z", now })).toThrow(
            /start/
        );
    });

    it("throws when both period and start are given", () => {
        expect(() => resolveTimeWindow({ period: "PT1H", start: "2026-01-01T00:00:00Z", now })).toThrow(/period/);
    });

    it("throws on unsupported periods", () => {
        expect(() => resolveTimeWindow({ period: "P1W", now })).toThrow(/period/);
        expect(() => resolveTimeWindow({ period: "1 day", now })).toThrow(/period/);
        expect(() => resolveTimeWindow({ period: "P", now })).toThrow(/period/);
        expect(() => resolveTimeWindow({ period: "PT", now })).toThrow(/period/);
        expect(() => resolveTimeWindow({ period: "PT0M", now })).toThrow(/period/);
    });

    it("throws when an explicit granularity would produce more than 1500 points", () => {
        expect(() => resolveTimeWindow({ period: "P2D", granularity: "PT1M", now })).toThrow(/granularity/);
    });
});

describe("summarizeMeasurements", () => {
    it("computes latest/min/max/avg ignoring nulls", () => {
        const [s] = summarizeMeasurements(
            [
                {
                    name: "CPU",
                    units: "PERCENT",
                    dataPoints: [
                        { timestamp: "t1", value: 1 },
                        { timestamp: "t2", value: null },
                        { timestamp: "t3", value: 3 },
                        { timestamp: "t4", value: 2 },
                    ],
                },
            ],
            { includeSeries: false }
        );
        expect(s).toMatchObject({
            name: "CPU",
            units: "PERCENT",
            latest: 2,
            min: 1,
            max: 3,
            avg: 2,
            points: 3,
            firstTimestamp: "t1",
            lastTimestamp: "t4",
        });
        expect(s?.series).toBeUndefined();
    });

    it("returns nulls for an all-null series", () => {
        const [s] = summarizeMeasurements(
            [{ name: "X", units: "BYTES", dataPoints: [{ timestamp: "t1", value: null }] }],
            { includeSeries: true }
        );
        expect(s).toMatchObject({ latest: null, min: null, max: null, avg: null, points: 0 });
    });

    it("downsamples series to maxSeriesPoints and always keeps the last point", () => {
        const dataPoints = Array.from({ length: 200 }, (_, i) => ({ timestamp: `t${i}`, value: i }));
        const [s] = summarizeMeasurements([{ name: "X", units: "COUNT", dataPoints }], {
            includeSeries: true,
            maxSeriesPoints: 60,
        });
        expect(s?.series).toHaveLength(60);
        expect(s?.series?.at(-1)).toEqual({ timestamp: "t199", value: 199 });
        expect(s?.series?.[0]).toEqual({ timestamp: "t0", value: 0 });
    });
});
