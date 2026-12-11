export const GRANULARITIES = ["PT1M", "PT5M", "PT1H", "P1D"] as const;
export type Granularity = (typeof GRANULARITIES)[number];
export type TimeWindow = { start: string; end: string; granularity: Granularity };

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_POINTS = 1500;
const DEFAULT_PERIOD_MS = HOUR_MS;

const GRANULARITY_MS: Record<Granularity, number> = {
    PT1M: MINUTE_MS,
    PT5M: 5 * MINUTE_MS,
    PT1H: HOUR_MS,
    P1D: DAY_MS,
};

const PERIOD_PATTERN = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/;

function parsePeriod(period: string): number {
    const match = PERIOD_PATTERN.exec(period);
    const [, days, hours, minutes] = match ?? [];
    const ms = Number(days ?? 0) * DAY_MS + Number(hours ?? 0) * HOUR_MS + Number(minutes ?? 0) * MINUTE_MS;
    if (!match || ms <= 0) {
        throw new Error(
            `Invalid period "${period}". Use an ISO 8601 duration in days, hours and minutes, such as PT30M, PT6H, P7D or P1DT12H.`
        );
    }
    return ms;
}

function parseTimestamp(name: string, value: string): number {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) {
        throw new Error(`Invalid ${name} "${value}". Use an ISO 8601 timestamp.`);
    }
    return ms;
}

const RETENTION_MS: Record<Granularity, number> = {
    PT1M: 48 * HOUR_MS,
    PT5M: 48 * HOUR_MS,
    PT1H: 63 * DAY_MS,
    P1D: Number.POSITIVE_INFINITY,
};

function pickGranularity(windowMs: number, ageMs: number): Granularity {
    let byLength: Granularity;
    if (windowMs <= 6 * HOUR_MS) {
        byLength = "PT1M";
    } else if (windowMs <= 48 * HOUR_MS) {
        byLength = "PT5M";
    } else if (windowMs <= 62.5 * DAY_MS) {
        byLength = "PT1H";
    } else {
        byLength = "P1D";
    }
    const startIndex = GRANULARITIES.indexOf(byLength);
    for (const candidate of GRANULARITIES.slice(startIndex)) {
        if (ageMs <= RETENTION_MS[candidate]) {
            return candidate;
        }
    }
    return "P1D";
}

export function resolveTimeWindow({
    start,
    end,
    period,
    granularity,
    now = new Date(),
}: {
    start?: string;
    end?: string;
    period?: string;
    granularity?: Granularity;
    now?: Date;
}): TimeWindow {
    if (period !== undefined && start !== undefined) {
        throw new Error("Specify either period or start, not both.");
    }

    const endMs = end !== undefined ? parseTimestamp("end", end) : now.getTime();
    let startMs: number;
    if (start !== undefined) {
        startMs = parseTimestamp("start", start);
    } else {
        startMs = endMs - (period !== undefined ? parsePeriod(period) : DEFAULT_PERIOD_MS);
    }

    if (startMs >= endMs) {
        throw new Error("start must be earlier than end.");
    }

    const windowMs = endMs - startMs;
    const ageMs = now.getTime() - startMs;
    const resolved = granularity ?? pickGranularity(windowMs, ageMs);
    if (granularity !== undefined && windowMs / GRANULARITY_MS[granularity] > MAX_POINTS) {
        throw new Error(
            `granularity ${granularity} would produce more than ${MAX_POINTS} data points for this time window. Use a coarser granularity or a shorter window.`
        );
    }

    if (granularity !== undefined && ageMs > RETENTION_MS[granularity]) {
        const workable = pickGranularity(windowMs, ageMs);
        throw new Error(
            `granularity ${granularity} is not retained for data as old as start (${new Date(startMs).toISOString()}). Use ${workable} or coarser, or a more recent start.`
        );
    }

    return {
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        granularity: resolved,
    };
}

export type MeasurementSummary = {
    name: string;
    units: string;
    latest: number | null;
    min: number | null;
    max: number | null;
    avg: number | null;
    points: number;
    firstTimestamp?: string;
    lastTimestamp?: string;
    series?: { timestamp: string; value: number | null }[];
};

type RawMeasurement = {
    name?: string;
    units?: string;
    dataPoints?: { timestamp?: string; value?: number | null }[];
};

function downsample<T>(items: T[], max: number): T[] {
    if (items.length <= max) {
        return items;
    }
    if (max <= 1) {
        return items.slice(-1);
    }
    const step = (items.length - 1) / (max - 1);
    return Array.from({ length: max }, (_, i) => items[Math.round(i * step)] as T);
}

export function summarizeMeasurements(
    measurements: RawMeasurement[],
    options: { includeSeries: boolean; maxSeriesPoints?: number }
): MeasurementSummary[] {
    const maxSeriesPoints = options.maxSeriesPoints ?? 60;
    return measurements.map((measurement) => {
        const dataPoints = measurement.dataPoints ?? [];
        const values = dataPoints.flatMap((p) => (typeof p.value === "number" ? [p.value] : []));
        const sum = values.reduce((acc, v) => acc + v, 0);
        const summary: MeasurementSummary = {
            name: measurement.name ?? "",
            units: measurement.units ?? "",
            latest: values.at(-1) ?? null,
            min: values.length ? Math.min(...values) : null,
            max: values.length ? Math.max(...values) : null,
            avg: values.length ? sum / values.length : null,
            points: values.length,
            firstTimestamp: dataPoints[0]?.timestamp,
            lastTimestamp: dataPoints.at(-1)?.timestamp,
        };
        if (options.includeSeries) {
            summary.series = downsample(
                dataPoints.map((p) => ({ timestamp: p.timestamp ?? "", value: p.value ?? null })),
                maxSeriesPoints
            );
        }
        return summary;
    });
}
