// Runs the real Worker locally against a fake WHOOP and goes through Claude's whole login.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const H = 3_600_000;
const stamp = { start: "2026-01-02T04:00:00.000Z", timezone_offset: "-06:00", score_state: "SCORED" };
const asleep = { ...stamp, id: "s", cycle_id: 1, nap: false, end: "2026-01-02T12:00:00.000Z", score: {
  stage_summary: { total_light_sleep_time_milli: 4 * H, total_slow_wave_sleep_time_milli: H, total_rem_sleep_time_milli: 2 * H },
  sleep_needed: { baseline_milli: 8 * H, need_from_sleep_debt_milli: H, need_from_recent_strain_milli: 0, need_from_recent_nap_milli: -H } } };
const data = {
  "/v2/cycle": [{ ...stamp, id: 1, step_count: 9000, score: { strain: 10.55, kilojoule: 8368 } }],
  "/v2/recovery": [{ cycle_id: 1, score_state: "SCORED", score: { recovery_score: 66, hrv_rmssd_milli: 80.123, resting_heart_rate: 50 } }],
  "/v2/activity/sleep": [{ ...asleep, id: "n", nap: true }, asleep],
  "/v2/activity/workout": [{ ...stamp, id: "w", sport_name: "running", score_state: "PENDING_SCORE", end: "2026-01-02T05:00:00.000Z" }],
};

// ---------- fake WHOOP ----------
const whoop = { access: "", refresh: "", count: 0, refreshes: 0, userId: 12345, windows: [] };
const fake = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/oauth/oauth2/token") {
    let body = ""; for await (const c of req) body += c;
    const f = Object.fromEntries(new URLSearchParams(body));
    if (f.client_secret !== "test-secret") return send(401, {});
    if (f.grant_type === "refresh_token") {
      await new Promise((r) => setTimeout(r, 100));
      if (f.refresh_token !== whoop.refresh) return send(400, {});
      whoop.refreshes++;
    } else if (f.code !== "whoop-code") return send(400, {});
    whoop.access = `a${++whoop.count}`; whoop.refresh = `r${whoop.count}`;
    return send(200, { access_token: whoop.access, refresh_token: whoop.refresh, expires_in: 3600 });
  }
  if (req.headers.authorization !== `Bearer ${whoop.access}`) return send(401, {});
  const path = url.pathname.replace("/developer", "");
  if (path === "/v2/user/profile/basic") return send(200, { user_id: whoop.userId, first_name: "Sam", email: "x@example.com" });
  if (path === "/v2/user/measurement/body") return send(200, { height_meter: 1.8 });
  whoop.windows.push([url.searchParams.get("start"), url.searchParams.get("end")]);
  const i = Number(url.searchParams.get("nextToken") ?? 0), rows = data[path];
  send(200, { records: rows.slice(i, i + 1), next_token: i + 1 < rows.length ? String(i + 1) : null });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));

// ---------- the Worker ----------
const port = await new Promise((r) => { const s = tcp().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const origin = `http://localhost:${port}`;
const state = mkdtempSync(join(tmpdir(), "whoop-e2e-"));
const vars = { WHOOP_BASE: `http://127.0.0.1:${fake.address().port}`, WHOOP_CLIENT_SECRET: "test-secret",
  WHOOP_CLIENT_ID: "test-client", OWNER_ID: "12345", TIMEZONE: "America/Chicago" };
const worker = spawn("node_modules/.bin/wrangler", ["dev", "--port", port, "--persist-to", state, "--show-interactive-dev-session=false",
  ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
  { env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = ""; worker.stdout.on("data", (d) => { log += d; }); worker.stderr.on("data", (d) => { log += d; });
const stop = () => { try { process.kill(-worker.pid, "SIGKILL"); } catch { /* already gone */ } fake.close(); rmSync(state, { recursive: true, force: true }); };
const watchdog = setTimeout(() => { console.error("TIMED OUT\n" + log.slice(-4000)); stop(); process.exit(1); }, 50_000);

// ---------- helpers ----------
const req = (path, init = {}) => fetch(path.startsWith("http") ? path : origin + path, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...init });
const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const form = (body, headers = {}) => ({ method: "POST", body: new URLSearchParams(body), headers: { origin, ...headers } });
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("ok  " + name); }

async function register(uri = CALLBACK) {
  return req("/oauth/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude <b>", redirect_uris: [uri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
}
async function toWhoop(clientId) {
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "claude-state", scope: "whoop:read offline_access",
    resource: `${origin}/mcp`, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const consent = await req(`/authorize?${q}`);
  const html = await consent.text();
  assert.equal(consent.status, 200, html);
  assert.ok(!html.includes("<b>") && html.includes("claude.ai"));
  const handle = /name="handle" value="([^"]+)"/.exec(html)[1];
  return { verifier, handle, cookie: cookies(consent) };
}
async function approve({ handle, cookie }) {
  const r = await req("/authorize", form({ handle, decision: "approve" }, { cookie }));
  assert.equal(r.status, 302, await r.text());
  const to = new URL(r.headers.get("location"));
  assert.equal(to.searchParams.get("redirect_uri"), `${origin}/callback`);
  assert.ok(to.searchParams.get("scope").includes("offline"));
  return { state: to.searchParams.get("state"), cookie: cookies(r) };
}
let token;
const rpc = (method, params, bearer = token) => req("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(bearer && { authorization: `Bearer ${bearer}` }) } });
async function tool(name, args) {
  const { result } = await (await rpc("tools/call", { name, arguments: args })).json();
  return { isError: result.isError, text: result.content[0].text, get json() { return JSON.parse(this.text); } };
}

// ---------- tests ----------
try {
  for (let i = 0; ; i++) {
    try { await fetch(origin + "/nope", { signal: AbortSignal.timeout(1000) }); break; } catch { if (i > 80) throw new Error("Worker did not start"); await new Promise((r) => setTimeout(r, 250)); }
  }

  await test("no token: 401 that points Claude to the login", async () => {
    for (const bearer of [null, "made-up"]) {
      const r = await rpc("tools/list", {}, bearer);
      assert.equal(r.status, 401);
      const url = /resource_metadata="([^"]+)"/.exec(r.headers.get("www-authenticate"))[1];
      const meta = await (await req(url)).json();
      assert.equal(meta.resource, `${origin}/mcp`);
      const as = await (await req("/.well-known/oauth-authorization-server")).json();
      assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
      assert.equal(as.client_id_metadata_document_supported, true);
      assert.ok(as.token_endpoint_auth_methods_supported.includes("none") && as.registration_endpoint);
    }
  });
  await test("only Claude's address can register", async () => {
    for (const bad of ["https://evil.example/cb", "http://localhost:1/cb"]) assert.equal((await register(bad)).status, 403);
  });
  const { client_id } = await (await register()).json();

  await test("approval can't be forged from another browser", async () => {
    const { handle } = await toWhoop(client_id);
    assert.equal((await req("/authorize", form({ handle, decision: "approve" }))).status, 400);
  });
  await test("cancel returns to Claude with access_denied", async () => {
    const { handle, cookie } = await toWhoop(client_id);
    const r = await req("/authorize", form({ handle, decision: "deny" }, { cookie }));
    assert.equal(new URL(r.headers.get("location")).searchParams.get("error"), "access_denied");
  });
  await test("callback without the browser's cookie is refused", async () => {
    const up = await approve(await toWhoop(client_id));
    assert.equal((await req(`/callback?code=whoop-code&state=${up.state}`)).status, 400);
  });
  await test("someone else's WHOOP account is refused", async () => {
    whoop.userId = 999;
    const up = await approve(await toWhoop(client_id));
    const r = await req(`/callback?code=whoop-code&state=${up.state}`, { headers: { cookie: up.cookie } });
    assert.equal(r.status, 403); assert.equal(r.headers.get("location"), null);
    whoop.userId = 12345;
  });

  await test("owner login gives Claude a token", async () => {
    const start = await toWhoop(client_id);
    const up = await approve(start);
    const back = await req(`/callback?code=whoop-code&state=${up.state}`, { headers: { cookie: up.cookie } });
    const to = new URL(back.headers.get("location"));
    assert.equal(to.origin + to.pathname, CALLBACK); assert.equal(to.searchParams.get("state"), "claude-state");
    const grant = { grant_type: "authorization_code", code: to.searchParams.get("code"), client_id, redirect_uri: CALLBACK, resource: `${origin}/mcp` };
    const wrong = await req("/oauth/token", form({ ...grant, code_verifier: "x".repeat(43) }));
    assert.notEqual(wrong.status, 200);
    let r = await req("/oauth/token", form({ ...grant, code_verifier: start.verifier }));
    let t = await r.json();
    assert.equal(r.status, 200, JSON.stringify(t));
    r = await req("/oauth/token", form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id }));
    t = await r.json(); assert.equal(r.status, 200, JSON.stringify(t));
    token = t.access_token;
  });

  await test("tools list and handshake", async () => {
    const init = (await (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()).result;
    assert.equal(init.protocolVersion, "2025-06-18");
    const { tools } = (await (await rpc("tools/list")).json()).result;
    assert.equal(tools.length, 6); assert.ok(tools.every((t) => t.annotations.readOnlyHint));
    assert.equal((await (await rpc("nope")).json()).error.code, -32601);
  });
  await test("daily summary joins data and ignores naps", async () => {
    const [d] = (await tool("get_daily_summary", {})).json;
    assert.deepEqual([d.date, d.recovery_percent, d.hrv_rmssd_ms, d.sleep_asleep_hours, d.sleep_needed_hours, d.calories, d.steps],
      ["2026-01-02", 66, 80.1, 7, 8, 2000, 9000]);
  });
  await test("every page is read, unscored values are null, email is left out", async () => {
    assert.deepEqual((await tool("get_sleep", {})).json.map((s) => s.id), ["n", "s"]);
    const [w] = (await tool("get_workouts", {})).json;
    assert.equal(w.strain, null); assert.equal(w.start, "2026-01-01T22:00-06:00");
    assert.deepEqual((await tool("get_profile")).json, { first_name: "Sam", height_meter: 1.8 });
  });
  await test("days follow local midnight, including clock changes", async () => {
    whoop.windows.length = 0;
    await tool("get_cycles", { start_date: "2026-03-08", end_date: "2026-03-08" });
    assert.deepEqual(whoop.windows[0], ["2026-03-08T06:00:00.000Z", "2026-03-09T05:00:00.000Z"]);
  });
  await test("bad dates give a clear error", async () => {
    for (const a of [{ days: 0 }, { days: 999 }, { start_date: "nope" }, { start_date: "2026-02-31" }, { start_date: "2026-02-01", end_date: "2026-01-01" }])
      assert.equal((await tool("get_cycles", a)).isError, true);
  });
  await test("simultaneous requests share one WHOOP refresh", async () => {
    whoop.access = "revoked-early"; whoop.refreshes = 0;
    const all = await Promise.all(Array.from({ length: 8 }, () => tool("get_daily_summary", {})));
    assert.ok(all.every((r) => !r.isError)); assert.equal(whoop.refreshes, 1);
  });
  if (process.env.MCP_PYTHON) await test("official MCP client works", async () => {
    const { stdout } = await promisify(execFile)(process.env.MCP_PYTHON, ["test/official_client.py", `${origin}/mcp`], { env: { ...process.env, TOKEN: token }, timeout: 20_000 });
    assert.match(stdout, /6 tools, first name Sam/);
  });
  await test("dead WHOOP login asks you to reconnect", async () => {
    whoop.access = "x"; whoop.refresh = "x";
    const r = await tool("get_recovery", {});
    assert.ok(r.isError && /reconnect/.test(r.text));
  });
  console.log(`\n${passed} passed`);
} catch (e) {
  console.error("FAILED:", e, "\n--- worker log ---\n" + log.slice(-3500)); process.exitCode = 1;
} finally { clearTimeout(watchdog); stop(); }
