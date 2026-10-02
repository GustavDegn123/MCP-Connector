-- Sensordata (IoT-demo): forespørgsler som supabase-js ikke kan udtrykke (DISTINCT ON, tidsspande).
-- Kaldes via RPC med service-nøglen; anon/authenticated har ingen adgang.

CREATE INDEX IF NOT EXISTS idx_sensor_device_metric_time
  ON sensor_readings (device_id, metric, recorded_at DESC);

-- Seneste måling pr. metric pr. enhed.
CREATE OR REPLACE FUNCTION sensor_latest(p_device_id TEXT DEFAULT NULL)
RETURNS TABLE (device_id TEXT, device_type TEXT, metric TEXT, value DOUBLE PRECISION, unit TEXT, status TEXT, recorded_at TIMESTAMPTZ)
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT DISTINCT ON (r.device_id, r.metric)
    r.device_id, r.device_type, r.metric, r.value, r.unit, r.status, r.recorded_at
  FROM sensor_readings r
  WHERE p_device_id IS NULL OR r.device_id = p_device_id
  ORDER BY r.device_id, r.metric, r.recorded_at DESC
$$;

-- Aggregerede tidsserier; status er den værste i spandet. Returnerer de nyeste p_limit spande.
CREATE OR REPLACE FUNCTION sensor_series(
  p_device_id TEXT, p_metric TEXT, p_since TIMESTAMPTZ, p_bucket_seconds INT, p_limit INT DEFAULT 200
)
RETURNS TABLE (
  bucket TIMESTAMPTZ, metric TEXT, unit TEXT, avg_value DOUBLE PRECISION, min_value DOUBLE PRECISION,
  max_value DOUBLE PRECISION, samples BIGINT, status TEXT
)
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT * FROM (
    SELECT
      date_bin(make_interval(secs => p_bucket_seconds), r.recorded_at, TIMESTAMPTZ '2000-01-01 00:00:00+00') AS bucket,
      r.metric,
      min(r.unit),
      avg(r.value),
      min(r.value),
      max(r.value),
      count(*),
      (ARRAY['normal', 'warning', 'critical'])[max(CASE r.status WHEN 'critical' THEN 3 WHEN 'warning' THEN 2 ELSE 1 END)]
    FROM sensor_readings r
    WHERE r.device_id = p_device_id
      AND (p_metric IS NULL OR r.metric = p_metric)
      AND r.recorded_at >= p_since
    GROUP BY 1, 2
    ORDER BY 1 DESC, 2
    LIMIT p_limit
  ) t
  ORDER BY t.bucket, t.metric
$$;

-- Warning/critical-målinger grupperet pr. enhed og metric, med højeste værdi (critical før warning).
CREATE OR REPLACE FUNCTION sensor_anomalies(p_device_id TEXT, p_since TIMESTAMPTZ)
RETURNS TABLE (
  device_id TEXT, device_type TEXT, metric TEXT, unit TEXT, critical_count BIGINT, warning_count BIGINT,
  peak_value DOUBLE PRECISION, peak_status TEXT, peak_at TIMESTAMPTZ, first_at TIMESTAMPTZ, last_at TIMESTAMPTZ
)
LANGUAGE sql STABLE SET search_path = public AS $$
  WITH a AS (
    SELECT * FROM sensor_readings r
    WHERE r.status IN ('warning', 'critical')
      AND r.recorded_at >= p_since
      AND (p_device_id IS NULL OR r.device_id = p_device_id)
  ),
  peak AS (
    SELECT DISTINCT ON (a.device_id, a.metric) a.device_id, a.metric, a.value, a.status, a.recorded_at
    FROM a
    ORDER BY a.device_id, a.metric, (a.status = 'critical') DESC, a.value DESC
  )
  SELECT
    a.device_id, min(a.device_type), a.metric, min(a.unit),
    count(*) FILTER (WHERE a.status = 'critical'),
    count(*) FILTER (WHERE a.status = 'warning'),
    p.value, p.status, p.recorded_at,
    min(a.recorded_at), max(a.recorded_at)
  FROM a JOIN peak p ON p.device_id = a.device_id AND p.metric = a.metric
  GROUP BY a.device_id, a.metric, p.value, p.status, p.recorded_at
  ORDER BY count(*) FILTER (WHERE a.status = 'critical') DESC, count(*) DESC, a.device_id, a.metric
$$;

-- Daglig aggregering (dansk kalenderdag) for de seneste p_days dage inkl. i dag.
CREATE OR REPLACE FUNCTION sensor_daily(p_device_id TEXT, p_days INT)
RETURNS TABLE (
  day DATE, metric TEXT, unit TEXT, avg_value DOUBLE PRECISION, min_value DOUBLE PRECISION,
  max_value DOUBLE PRECISION, samples BIGINT, warning_count BIGINT, critical_count BIGINT
)
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT
    (r.recorded_at AT TIME ZONE 'Europe/Copenhagen')::date,
    r.metric,
    min(r.unit),
    avg(r.value),
    min(r.value),
    max(r.value),
    count(*),
    count(*) FILTER (WHERE r.status = 'warning'),
    count(*) FILTER (WHERE r.status = 'critical')
  FROM sensor_readings r
  WHERE r.device_id = p_device_id
    AND r.recorded_at >= (date_trunc('day', now() AT TIME ZONE 'Europe/Copenhagen') - make_interval(days => p_days - 1))
                         AT TIME ZONE 'Europe/Copenhagen'
  GROUP BY 1, 2
  ORDER BY 1, 2
$$;

REVOKE EXECUTE ON FUNCTION sensor_latest(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION sensor_series(TEXT, TEXT, TIMESTAMPTZ, INT, INT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION sensor_anomalies(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION sensor_daily(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sensor_latest(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION sensor_series(TEXT, TEXT, TIMESTAMPTZ, INT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION sensor_anomalies(TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION sensor_daily(TEXT, INT) TO service_role;
