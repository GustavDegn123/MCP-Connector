// Genererer 7 dages realistiske sensordata for demo-udstyret og skriver dem til sensor_readings.
// Kør med: npx tsx scripts/simulate-sensors.ts
// Eksisterende målinger for de tre enheder slettes først, så scriptet kan køres igen.

import { supabase } from "../src/db/supabase.js";

const DAYS = 7;
const STEP_SECONDS = 30;
const BATCH_SIZE = 500;
const PARALLEL_INSERTS = 4;

interface Reading {
  device_id: string;
  device_type: string;
  metric: string;
  value: number;
  unit: string;
  status: "normal" | "warning" | "critical";
  recorded_at: string;
}

// Grænseværdier: warning ved ≥ 80 %, critical ved ≥ 95 %. Metrics uden grænse er altid normal.
const METRICS: Record<string, { type: string; metrics: Record<string, { unit: string; limit?: number }> }> = {
  "pump-01": {
    type: "centrifugal_pump",
    metrics: {
      temperature: { unit: "°C", limit: 100 },
      pressure: { unit: "bar", limit: 6 },
      vibration: { unit: "mm/s", limit: 11.2 },
      flow_rate: { unit: "l/min", limit: 220 },
    },
  },
  "oven-01": {
    type: "industrial_oven",
    metrics: {
      temperature: { unit: "°C", limit: 1100 },
      gas_consumption: { unit: "m³/h", limit: 60 },
      door_status: { unit: "0/1" },
      exhaust_temp: { unit: "°C", limit: 700 },
    },
  },
  "compressor-01": {
    type: "air_compressor",
    metrics: {
      pressure: { unit: "bar", limit: 13 },
      temperature: { unit: "°C", limit: 110 },
      rpm: { unit: "RPM", limit: 3800 },
      power_consumption: { unit: "kW", limit: 30 },
    },
  },
};

// Seedet PRNG, så samme kørsel giver samme datasæt (mulberry32).
let seed = 20261002;
function rand(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const noise = (amplitude: number) => (rand() * 2 - 1) * amplitude;
const between = (min: number, max: number) => min + rand() * (max - min);
const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function status(value: number, limit?: number): Reading["status"] {
  if (limit === undefined) return "normal";
  if (value >= limit * 0.95) return "critical";
  if (value >= limit * 0.8) return "warning";
  return "normal";
}

// --- Tidsakse ---

const end = Math.floor(Date.now() / (STEP_SECONDS * 1000)) * STEP_SECONDS * 1000;
const count = (DAYS * 86_400) / STEP_SECONDS;
const start = end - (count - 1) * STEP_SECONDS * 1000;
const samplesPerHour = 3600 / STEP_SECONDS;

// --- pump-01: slid (stigende temperatur), korte fejl-spikes og en anomali-hændelse for 2 dage siden ---

const ANOMALY_START = count - 2 * 24 * samplesPerHour;
const ANOMALY_LENGTH = 2 * samplesPerHour;

function pumpValues(): Record<string, number>[] {
  const out: Record<string, number>[] = [];
  let faultLeft = 0;
  let fault = { temperature: 0, pressure: 0, vibration: 0, flow: 0 };

  for (let i = 0; i < count; i++) {
    const wear = 8 * (i / count); // +8 °C over ugen
    let temperature = 45 + wear + noise(3);
    let pressure = 4.2 + noise(0.3);
    let vibration = 2.1 + noise(0.5);
    let flow = 150 + noise(10);

    // Sjældne korte fejl (~10 pr. uge), 2–5 minutter.
    if (faultLeft === 0 && rand() < 1 / 2000) {
      faultLeft = Math.round(between(4, 10));
      fault = { temperature: between(85, 95), pressure: between(1, 2), vibration: between(8, 12), flow: between(60, 95) };
    }
    if (faultLeft > 0) {
      faultLeft--;
      temperature = fault.temperature + noise(1);
      pressure = fault.pressure + noise(0.1);
      vibration = fault.vibration + noise(0.4);
      flow = fault.flow + noise(5);
    }

    // Anomali: lejeskade der udvikler sig over 2 timer, hvorefter pumpen serviceres.
    const a = i - ANOMALY_START;
    if (a >= 0 && a < ANOMALY_LENGTH) {
      const p = Math.pow(a / ANOMALY_LENGTH, 1.5);
      temperature = lerp(45 + wear, 93, p) + noise(2);
      vibration = lerp(2.1, 11.5, p) + noise(0.5);
      flow = lerp(150, 60, p) + noise(6);
      pressure = lerp(4.2, 1.6, p) + noise(0.2);
    }

    out.push({
      temperature,
      pressure: Math.max(0, pressure),
      vibration: Math.max(0, vibration),
      flow_rate: Math.max(0, flow),
    });
  }
  return out;
}

// --- oven-01: 3 komplette opvarmning/hold/afkøling-cykler + den 4. cyklus i gang nu ---
// Faseforhold som spec'en: 30 enheder op, 100 hold, 30 ned; strakt så 3,5 cyklus fylder ugen.

const OVEN_UNITS = { rampUp: 30, hold: 100, rampDown: 30 };
const OVEN_CYCLE_UNITS = OVEN_UNITS.rampUp + OVEN_UNITS.hold + OVEN_UNITS.rampDown;
const OVEN_UNIT_SAMPLES = Math.floor(count / (3.5 * OVEN_CYCLE_UNITS));

function ovenValues(): Record<string, number>[] {
  const out: Record<string, number>[] = [];
  const ambient = 20;
  const target = 850;

  for (let i = 0; i < count; i++) {
    const unit = (i / OVEN_UNIT_SAMPLES) % OVEN_CYCLE_UNITS;
    let base: number;
    let gasFactor: number;
    let door = 0;
    if (unit < OVEN_UNITS.rampUp) {
      base = lerp(ambient, target, unit / OVEN_UNITS.rampUp);
      gasFactor = 1.15; // opvarmning kræver ekstra gas
    } else if (unit < OVEN_UNITS.rampUp + OVEN_UNITS.hold) {
      base = target;
      gasFactor = 1;
    } else {
      base = lerp(target, ambient, (unit - OVEN_UNITS.rampUp - OVEN_UNITS.hold) / OVEN_UNITS.rampDown);
      gasFactor = 0.15; // brændere på pilot
      door = 1;
    }

    const temperature = Math.max(ambient - 2, base + noise(base > 100 ? 15 : 2));
    const load = (temperature - ambient) / (target - ambient);
    out.push({
      temperature,
      gas_consumption: Math.max(0, 45 * clamp(load, 0, 1.05) * gasFactor + noise(1.5)),
      door_status: door,
      exhaust_temp: Math.max(ambient, temperature * 0.6 + noise(8)),
    });
  }
  return out;
}

// --- compressor-01: trykcyklus 6 → 10 → 6 bar (20 min), temperatur og effekt følger trykket ---

const COMPRESSOR_PERIOD = 40;

function compressorValues(): Record<string, number>[] {
  const out: Record<string, number>[] = [];
  for (let i = 0; i < count; i++) {
    const phase = (i % COMPRESSOR_PERIOD) / COMPRESSOR_PERIOD;
    const triangle = phase < 0.5 ? phase * 2 : 2 - phase * 2;
    const pressure = 6 + 4 * triangle + noise(0.15);
    const rpm = 2900 + noise(50);
    out.push({
      pressure,
      temperature: 75 + (pressure - 8) * 3.5 + noise(1.5),
      rpm,
      power_consumption: 22 * (rpm / 2900) + (pressure - 8) * 0.4 + noise(0.5),
    });
  }
  return out;
}

// --- Saml og indsæt ---

function toReadings(deviceId: string, values: Record<string, number>[]): Reading[] {
  const { type, metrics } = METRICS[deviceId]!;
  const rows: Reading[] = [];
  values.forEach((sample, i) => {
    const recordedAt = new Date(start + i * STEP_SECONDS * 1000).toISOString();
    for (const [metric, { unit, limit }] of Object.entries(metrics)) {
      const value = Math.round(sample[metric]! * 100) / 100;
      rows.push({ device_id: deviceId, device_type: type, metric, value, unit, status: status(value, limit), recorded_at: recordedAt });
    }
  });
  return rows;
}

async function insertAll(rows: Reading[]): Promise<void> {
  const batches: Reading[][] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) batches.push(rows.slice(i, i + BATCH_SIZE));

  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++]!;
      const { error } = await supabase().from("sensor_readings").insert(batch);
      if (error) throw new Error(`Insert fejlede: ${error.message}`);
      done++;
      if (done % 20 === 0 || done === batches.length) {
        process.stdout.write(`\r  ${done}/${batches.length} batches (${Math.min(done * BATCH_SIZE, rows.length).toLocaleString("da-DK")} rækker)`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_INSERTS }, worker));
  process.stdout.write("\n");
}

async function main(): Promise<void> {
  const devices = Object.keys(METRICS);
  console.log(`Periode: ${new Date(start).toISOString()} → ${new Date(end).toISOString()} (${count.toLocaleString("da-DK")} tidspunkter pr. enhed)`);
  console.log(`pump-01 anomali: ${new Date(start + ANOMALY_START * STEP_SECONDS * 1000).toISOString()} (2 timer)`);

  for (const deviceId of devices) {
    const { error } = await supabase().from("sensor_readings").delete().eq("device_id", deviceId);
    if (error) throw new Error(`Kunne ikke slette gamle data for ${deviceId}: ${error.message}`);
  }
  console.log("Gamle målinger for demo-enhederne er slettet.");

  const generators: Record<string, () => Record<string, number>[]> = {
    "pump-01": pumpValues,
    "oven-01": ovenValues,
    "compressor-01": compressorValues,
  };

  for (const deviceId of devices) {
    const rows = toReadings(deviceId, generators[deviceId]!());
    const warnings = rows.filter((r) => r.status === "warning").length;
    const criticals = rows.filter((r) => r.status === "critical").length;
    console.log(`${deviceId}: ${rows.length.toLocaleString("da-DK")} rækker (${warnings} warning, ${criticals} critical)`);
    await insertAll(rows);
  }
  console.log("Færdig.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
