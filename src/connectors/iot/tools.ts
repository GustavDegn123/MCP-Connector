import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { supabase } from "../../db/supabase.js";

const deviceId = z.string().min(1).max(100);

export const equipmentStatusSchema = z.object({
  device_id: deviceId.optional().describe("Enheds-id, fx pump-01. Udelad for at vise alle enheder"),
});

export const SENSOR_INTERVALS = { raw: 30, "1min": 60, "5min": 300, "15min": 900, "1hour": 3600 } as const;

export const getSensorReadingsSchema = z.object({
  device_id: deviceId.describe("Enheds-id, fx pump-01"),
  metric: z.string().min(1).max(100).optional().describe("Filtrer på én metric, fx temperature"),
  hours: z.number().min(0.1).max(168).default(24).describe("Antal timer tilbage (max 168 = 1 uge)"),
  interval: z.enum(Object.keys(SENSOR_INTERVALS) as [keyof typeof SENSOR_INTERVALS, ...(keyof typeof SENSOR_INTERVALS)[]])
    .default("raw")
    .describe("raw (rå målinger hvert 30. sek) eller aggregeret: 1min, 5min, 15min, 1hour. Gøres grovere automatisk over 200 punkter"),
});

export const detectAnomaliesSchema = z.object({
  device_id: deviceId.optional().describe("Enheds-id, fx pump-01. Udelad for alle enheder"),
  hours: z.number().min(0.1).max(720).default(24).describe("Antal timer tilbage"),
});

export const equipmentHistorySchema = z.object({
  device_id: deviceId.describe("Enheds-id, fx pump-01"),
  days: z.number().int().min(1).max(30).default(7).describe("Antal dage inkl. i dag (max 30)"),
});

// --- Sensordata (IoT-demo): ligger i Supabase, forespørgsler i supabase/003_sensor_functions.sql ---

const MAX_SENSOR_POINTS = 200;
const SENSOR_SAMPLE_SECONDS = 30;
// Trin der vælges imellem, når det ønskede interval giver mere end MAX_SENSOR_POINTS punkter.
const SENSOR_BUCKET_STEPS = [30, 60, 300, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
const STATUS_RANK: Record<string, number> = { critical: 2, warning: 1, normal: 0 };

interface LatestReading {
  device_id: string;
  device_type: string;
  metric: string;
  value: number;
  unit: string;
  status: string | null;
  recorded_at: string;
}

async function sensorRpc<T>(fn: string, args: Record<string, unknown>): Promise<T[]> {
  const { data, error } = await supabase().rpc(fn, args);
  if (error) throw new Error(`Kunne ikke hente sensordata: ${error.message}`);
  return (data ?? []) as T[];
}

// "2026-10-02 14:30:00" i dansk tid – kortere end ISO og entydigt for Claude.
function sensorTime(iso: string): string {
  return new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", timeZone: DEFAULT_TIME_ZONE })
    .format(new Date(iso));
}

const round = (value: number) => Math.round(value * 100) / 100;

function bucketLabel(seconds: number): string {
  if (seconds === SENSOR_SAMPLE_SECONDS) return "raw";
  if (seconds % 3600 === 0) return `${seconds / 3600}hour`;
  return `${seconds / 60}min`;
}

async function latestReadings(device?: string): Promise<LatestReading[]> {
  return sensorRpc<LatestReading>("sensor_latest", { p_device_id: device ?? null });
}

// Fejltekst til Claude med de kendte enheder, så den kan prøve igen med et gyldigt id.
async function unknownDevice(device: string): Promise<string> {
  const devices = [...new Set((await latestReadings()).map((r) => r.device_id))];
  return devices.length === 0
    ? "Der er ingen sensordata endnu. Kør scripts/simulate-sensors.ts for at generere demo-data."
    : `Ingen sensordata for enheden "${device}". Kendte enheder: ${devices.join(", ")}`;
}

export async function equipmentStatus(_userId: string, { device_id }: z.output<typeof equipmentStatusSchema>): Promise<string> {
  const rows = await latestReadings(device_id);
  if (rows.length === 0) return unknownDevice(device_id ?? "");

  const devices = new Map<string, { device: string; type: string; status: string; updated: string; metrics: unknown[] }>();
  for (const r of rows) {
    const status = r.status ?? "normal";
    let d = devices.get(r.device_id);
    if (!d) devices.set(r.device_id, (d = { device: r.device_id, type: r.device_type, status: "normal", updated: r.recorded_at, metrics: [] }));
    if (STATUS_RANK[status]! > STATUS_RANK[d.status]!) d.status = status;
    if (r.recorded_at > d.updated) d.updated = r.recorded_at;
    d.metrics.push({ metric: r.metric, value: r.value, unit: r.unit, status });
  }
  return JSON.stringify(
    [...devices.values()].map((d) => ({ ...d, updated: sensorTime(d.updated) })),
    null,
    2,
  );
}

export async function getSensorReadings(
  _userId: string,
  { device_id, metric, hours, interval }: z.output<typeof getSensorReadingsSchema>,
): Promise<string> {
  const latest = await latestReadings(device_id);
  if (latest.length === 0) return unknownDevice(device_id);
  const metrics = latest.map((r) => r.metric);
  if (metric && !metrics.includes(metric)) {
    return `Enheden ${device_id} har ingen metric "${metric}". Tilgængelige: ${metrics.join(", ")}`;
  }

  // Vælg det mindste trin, der både er mindst det ønskede og holder sig under punktgrænsen.
  const metricCount = metric ? 1 : metrics.length;
  const needed = (hours * 3600 * metricCount) / MAX_SENSOR_POINTS;
  const requested = SENSOR_INTERVALS[interval];
  const bucket = SENSOR_BUCKET_STEPS.find((s) => s >= Math.max(requested, needed)) ?? SENSOR_BUCKET_STEPS.at(-1)!;
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  const series = new Map<string, { metric: string; unit: string; points: Record<string, unknown>[] }>();
  const add = (m: string, unit: string, point: Record<string, unknown>) => {
    let s = series.get(m);
    if (!s) series.set(m, (s = { metric: m, unit, points: [] }));
    s.points.push(point);
  };

  if (bucket === SENSOR_SAMPLE_SECONDS) {
    let query = supabase()
      .from("sensor_readings")
      .select("recorded_at, metric, value, unit, status")
      .eq("device_id", device_id)
      .gte("recorded_at", since)
      .order("recorded_at", { ascending: false })
      .limit(MAX_SENSOR_POINTS);
    if (metric) query = query.eq("metric", metric);
    const { data, error } = await query;
    if (error) throw new Error(`Kunne ikke hente sensordata: ${error.message}`);
    for (const r of (data ?? []).reverse()) {
      add(r.metric, r.unit, { timestamp: sensorTime(r.recorded_at), value: r.value, status: r.status ?? "normal" });
    }
  } else {
    const rows = await sensorRpc<{
      bucket: string; metric: string; unit: string; avg_value: number; min_value: number; max_value: number; status: string;
    }>("sensor_series", {
      p_device_id: device_id,
      p_metric: metric ?? null,
      p_since: since,
      p_bucket_seconds: bucket,
      p_limit: MAX_SENSOR_POINTS,
    });
    for (const r of rows) {
      add(r.metric, r.unit, {
        timestamp: sensorTime(r.bucket),
        value: round(r.avg_value),
        min: round(r.min_value),
        max: round(r.max_value),
        status: r.status,
      });
    }
  }

  const used = bucketLabel(bucket);
  // Kompakt JSON: op til 200 punkter fylder ellers dobbelt så mange tokens indrykket.
  return JSON.stringify(
    {
      device: device_id,
      hours,
      interval: used,
      note: used !== interval
        ? `Intervallet er justeret fra ${interval} til ${used} for at holde sig under ${MAX_SENSOR_POINTS} datapunkter.`
        : undefined,
      aggregation: bucket === SENSOR_SAMPLE_SECONDS ? undefined : "value er gennemsnit; status er den værste i intervallet",
      series: [...series.values()],
    },
  );
}

export async function detectAnomalies(_userId: string, { device_id, hours }: z.output<typeof detectAnomaliesSchema>): Promise<string> {
  const rows = await sensorRpc<{
    device_id: string; device_type: string; metric: string; unit: string; critical_count: number; warning_count: number;
    peak_value: number; peak_status: string; peak_at: string; first_at: string; last_at: string;
  }>("sensor_anomalies", {
    p_device_id: device_id ?? null,
    p_since: new Date(Date.now() - hours * 3600 * 1000).toISOString(),
  });

  if (rows.length === 0) {
    if (device_id && (await latestReadings(device_id)).length === 0) return unknownDevice(device_id);
    return `Ingen anomalier (warning/critical) ${device_id ? `for ${device_id} ` : ""}de seneste ${hours} timer.`;
  }
  return JSON.stringify(
    {
      hours,
      anomalies: rows.map((r) => ({
        device: r.device_id,
        type: r.device_type,
        metric: r.metric,
        severity: r.critical_count > 0 ? "critical" : "warning",
        critical: r.critical_count,
        warning: r.warning_count,
        peak: { value: r.peak_value, unit: r.unit, status: r.peak_status, at: sensorTime(r.peak_at) },
        first: sensorTime(r.first_at),
        last: sensorTime(r.last_at),
      })),
    },
    null,
    2,
  );
}

export async function equipmentHistory(_userId: string, { device_id, days }: z.output<typeof equipmentHistorySchema>): Promise<string> {
  const rows = await sensorRpc<{
    day: string; metric: string; unit: string; avg_value: number; min_value: number; max_value: number;
    samples: number; warning_count: number; critical_count: number;
  }>("sensor_daily", { p_device_id: device_id, p_days: days });
  if (rows.length === 0) return unknownDevice(device_id);

  const metrics = new Map<string, { metric: string; unit: string; days: unknown[] }>();
  for (const r of rows) {
    let m = metrics.get(r.metric);
    if (!m) metrics.set(r.metric, (m = { metric: r.metric, unit: r.unit, days: [] }));
    m.days.push({
      day: r.day,
      avg: round(r.avg_value),
      min: round(r.min_value),
      max: round(r.max_value),
      warning: r.warning_count || undefined,
      critical: r.critical_count || undefined,
    });
  }
  return JSON.stringify({ device: device_id, days, metrics: [...metrics.values()] }, null, 2);
}

export const iotTools: ConnectorTool[] = [
  defineOpenTool({
    name: "equipment_status",
    description: "Viser aktuel status for produktionsudstyr",
    schema: equipmentStatusSchema,
    annotations: { readOnlyHint: true },
    run: equipmentStatus,
  }),
  defineOpenTool({
    name: "get_sensor_readings",
    description: "Henter sensordata for en enhed over tid",
    schema: getSensorReadingsSchema,
    annotations: { readOnlyHint: true },
    run: getSensorReadings,
  }),
  defineOpenTool({
    name: "detect_anomalies",
    description: "Finder anomalier og advarsler i sensordata",
    schema: detectAnomaliesSchema,
    annotations: { readOnlyHint: true },
    run: detectAnomalies,
  }),
  defineOpenTool({
    name: "equipment_history",
    description: "Viser historisk oversigt og trends for en enhed",
    schema: equipmentHistorySchema,
    annotations: { readOnlyHint: true },
    run: equipmentHistory,
  }),
];
