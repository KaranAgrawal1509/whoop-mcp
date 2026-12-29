// WHOOP API access: token storage, fetching, and readable formatting.
import { DurableObject } from "cloudflare:workers";

export class UserError extends Error {}

const RECONNECT = "Open Claude's connector settings, then disconnect and reconnect WHOOP.";
const MAX_DAYS = 180; // stays under the free plan's limit of 50 outgoing requests per call
const base = (env) => env.WHOOP_BASE ?? "https://api.prod.whoop.com"; // overridden only in tests

export async function requestToken(env, fields) {
  const r = await fetch(`${base(env)}/oauth/oauth2/token`, {
    method: "POST",
    body: new URLSearchParams({
      ...fields, client_id: env.WHOOP_CLIENT_ID, client_secret: env.WHOOP_CLIENT_SECRET,
    }),
  });
  if (!r.ok) return { error: r.status };
  const t = await r.json();
  return {
    access: t.access_token, refresh: t.refresh_token,
    expires: Date.now() + (t.expires_in ?? 3600) * 1000,
  };
}

// WHOOP refresh tokens are single use. One Durable Object holds the token, so
// simultaneous requests share a single refresh instead of logging you out.
export class WhoopTokens extends DurableObject {
  async set(token) {
    await this.ctx.storage.put("token", token);
  }

  async get(rejected) {
    const token = await this.ctx.storage.get("token");
    if (!token) return { error: "missing" };
    if (token.access !== rejected && token.expires > Date.now() + 60_000) return { access: token.access };
    this.refreshing ??= this.refresh(token).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  async refresh(token) {
    if (!token.refresh) return { error: "missing" };
    const next = await requestToken(this.env, {
      grant_type: "refresh_token", refresh_token: token.refresh, scope: "offline",
    });
    if (next.error) return next;
    await this.ctx.storage.put("token", next);
    return { access: next.access };
  }
}

export const tokenStore = (env) => env.TOKENS.get(env.TOKENS.idFromName("owner"));

async function accessToken(env, rejected) {
  const t = await tokenStore(env).get(rejected);
  if (t.access) return t.access;
  if (t.error === "missing" || [400, 401, 403].includes(t.error)) {
    throw new UserError(`WHOOP needs you to log in again. ${RECONNECT}`);
  }
  throw new UserError(`WHOOP's login service returned HTTP ${t.error}. Try again later.`);
}

export const whoopGet = (env, path, token, params = {}) =>
  fetch(`${base(env)}/developer${path}?${new URLSearchParams(params)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

async function api(env, path, params) {
  let token = await accessToken(env);
  let r = await whoopGet(env, path, token, params);
  if (r.status === 401) {
    token = await accessToken(env, token);
    r = await whoopGet(env, path, token, params);
  }
  if (r.ok) return r.json();
  if (r.status === 429) throw new UserError("WHOOP's rate limit was reached. Try again in a minute.");
  if (r.status === 401 || r.status === 403) throw new UserError(`WHOOP denied access. ${RECONNECT}`);
  throw new UserError(`WHOOP returned HTTP ${r.status}. Try again later.`);
}

async function collect(env, path, { start, end }) {
  const records = [];
  let nextToken;
  do {
    const page = await api(env, path, { limit: 25, start, end, ...(nextToken && { nextToken }) });
    records.push(...(page.records ?? []));
    nextToken = page.next_token;
  } while (nextToken);
  return records;
}

// ---------- dates ----------

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

function parseDay(s) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || isoDay(ms) !== s) throw new UserError("Dates must look like 2026-01-31.");
  return ms;
}

/** Wall clock time in `tz`, expressed as if it were UTC. */
function wallClock(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(ms).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

function midnight(day, tz) {
  let t = day;
  for (let i = 0; i < 2; i++) t = day - (wallClock(t, tz) - t); // second pass settles clock changes
  return new Date(t).toISOString();
}

export function dateWindow({ days = 7, start_date, end_date }, tz, now = Date.now()) {
  if (!Number.isInteger(days) || days < 1) throw new UserError("days must be a whole number, 1 or more.");
  const last = end_date ? parseDay(end_date) : parseDay(isoDay(wallClock(now, tz)));
  const first = start_date ? parseDay(start_date) : last - (days - 1) * DAY;
  if (first > last) throw new UserError("The start date is after the end date.");
  if ((last - first) / DAY >= MAX_DAYS) throw new UserError(`Ask for at most ${MAX_DAYS} days at a time.`);
  return { start: midnight(first, tz), end: midnight(last + DAY, tz) };
}

// ---------- readable records ----------

const round = (x, digits = 1) => (x == null ? null : Number(x.toFixed(digits)));
const hours = (ms) => (ms == null ? null : round(ms / 3_600_000, 2));
const calories = (kj) => (kj == null ? null : Math.round(kj / 4.184));
const sum = (xs) => (xs.some((x) => x == null) ? null : xs.reduce((a, b) => a + b, 0));

function local(ts, offset) {
  if (!ts) return null;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offset ?? "");
  const minutes = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return new Date(Date.parse(ts) + minutes * 60_000).toISOString().slice(0, 16)
    + (m ? `${m[1]}${m[2]}:${m[3]}` : "+00:00");
}

const span = (r) => ({ start: local(r.start, r.timezone_offset), end: local(r.end, r.timezone_offset) });

function recovery(r) {
  const s = r.score ?? {};
  return {
    cycle_id: r.cycle_id, recorded_at_utc: r.created_at, score_state: r.score_state,
    recovery_percent: s.recovery_score ?? null, hrv_rmssd_ms: round(s.hrv_rmssd_milli),
    resting_heart_rate: s.resting_heart_rate ?? null, spo2_percent: round(s.spo2_percentage),
    skin_temp_celsius: round(s.skin_temp_celsius), still_calibrating: s.user_calibrating ?? null,
  };
}

function sleep(r) {
  const s = r.score ?? {}, st = s.stage_summary ?? {}, n = s.sleep_needed ?? {};
  const [light, deep, rem] = ["light", "slow_wave", "rem"].map((k) => st[`total_${k}_sleep_time_milli`]);
  return {
    id: r.id, cycle_id: r.cycle_id, nap: r.nap, ...span(r), score_state: r.score_state,
    asleep_hours: hours(sum([light, deep, rem])),
    needed_hours: hours(sum([n.baseline_milli, n.need_from_sleep_debt_milli,
      n.need_from_recent_strain_milli, n.need_from_recent_nap_milli])),
    in_bed_hours: hours(st.total_in_bed_time_milli), awake_hours: hours(st.total_awake_time_milli),
    light_hours: hours(light), deep_hours: hours(deep), rem_hours: hours(rem),
    disturbances: st.disturbance_count ?? null,
    performance_percent: round(s.sleep_performance_percentage),
    consistency_percent: round(s.sleep_consistency_percentage),
    efficiency_percent: round(s.sleep_efficiency_percentage), respiratory_rate: round(s.respiratory_rate),
  };
}

function workout(r) {
  const s = r.score ?? {}, z = s.zone_durations ?? {};
  return {
    id: r.id, sport: r.sport_name, ...span(r), score_state: r.score_state, strain: round(s.strain),
    average_heart_rate: s.average_heart_rate ?? null, max_heart_rate: s.max_heart_rate ?? null,
    calories: calories(s.kilojoule), distance_meters: round(s.distance_meter),
    altitude_gain_meters: round(s.altitude_gain_meter),
    minutes_in_hr_zone: Object.fromEntries(["zero", "one", "two", "three", "four", "five"].map(
      (name, i) => [i, z[`zone_${name}_milli`] == null ? null : round(z[`zone_${name}_milli`] / 60_000)])),
  };
}

function cycle(r) {
  const s = r.score ?? {};
  return {
    cycle_id: r.id, ...span(r), in_progress: !r.end, score_state: r.score_state, strain: round(s.strain),
    calories: calories(s.kilojoule), steps: r.step_count ?? null,
    average_heart_rate: s.average_heart_rate ?? null, max_heart_rate: s.max_heart_rate ?? null,
  };
}

// ---------- tools ----------

const list = (path, format) => async (env, args) =>
  (await collect(env, path, dateWindow(args, env.TIMEZONE))).map(format);

async function dailySummary(env, args) {
  const w = dateWindow(args, env.TIMEZONE);
  const [cycles, recoveries, sleeps] = await Promise.all(
    ["/v2/cycle", "/v2/recovery", "/v2/activity/sleep"].map((p) => collect(env, p, w)));
  const byCycle = (rows) => new Map(rows.map((r) => [r.cycle_id, r]));
  const rec = byCycle(recoveries.map(recovery));
  const slp = byCycle(sleeps.filter((s) => !s.nap).map(sleep));
  return cycles.map(cycle).map((c) => {
    const r = rec.get(c.cycle_id) ?? {}, s = slp.get(c.cycle_id) ?? {};
    return {
      date: (s.end ?? c.start).slice(0, 10), // the day you woke up
      in_progress: c.in_progress,
      recovery_percent: r.recovery_percent ?? null, hrv_rmssd_ms: r.hrv_rmssd_ms ?? null,
      resting_heart_rate: r.resting_heart_rate ?? null, spo2_percent: r.spo2_percent ?? null,
      skin_temp_celsius: r.skin_temp_celsius ?? null,
      sleep_asleep_hours: s.asleep_hours ?? null, sleep_needed_hours: s.needed_hours ?? null,
      sleep_deep_hours: s.deep_hours ?? null, sleep_rem_hours: s.rem_hours ?? null,
      sleep_performance_percent: s.performance_percent ?? null,
      strain: c.strain, calories: c.calories, steps: c.steps, average_heart_rate: c.average_heart_rate,
    };
  });
}

async function profile(env) {
  const [p, body] = await Promise.all([api(env, "/v2/user/profile/basic"), api(env, "/v2/user/measurement/body")]);
  return { first_name: p.first_name, ...body };
}

export const TOOLS = {
  get_daily_summary: { title: "Daily summary", dated: true, run: dailySummary,
    description: "One row per WHOOP day, newest first: recovery, HRV, resting heart rate, sleep and strain. Best starting point for trends." },
  get_recovery: { title: "Recovery", dated: true, run: list("/v2/recovery", recovery),
    description: "Recovery scores with HRV, resting heart rate, blood oxygen and skin temperature." },
  get_sleep: { title: "Sleep", dated: true, run: list("/v2/activity/sleep", sleep),
    description: "Sleeps and naps with stages, sleep need, efficiency and respiratory rate." },
  get_workouts: { title: "Workouts", dated: true, run: list("/v2/activity/workout", workout),
    description: "Workouts with sport, strain, heart rate, calories, distance and heart rate zones." },
  get_cycles: { title: "Daily strain", dated: true, run: list("/v2/cycle", cycle),
    description: "Daily WHOOP cycles with day strain, calories, steps and heart rate." },
  get_profile: { title: "Profile", run: profile,
    description: "The user's first name, height, weight and max heart rate." },
};
