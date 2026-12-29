"""Personal WHOOP MCP server. Talks only to WHOOP's official v2 API.

    python whoop_mcp.py login     connect your WHOOP account (run once)
    python whoop_mcp.py logout    revoke access and delete the saved token
    python whoop_mcp.py           run the MCP server over stdio
"""
import fcntl
import getpass
import json
import os
import secrets
import socket
import sys
import time
import webbrowser
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

API = "https://api.prod.whoop.com/developer"
AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth"
TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token"
PORT = 3000  # must match the redirect URL registered in the WHOOP app
REDIRECT_URI = f"http://localhost:{PORT}/callback"
SCOPES = ("offline read:recovery read:cycles read:sleep read:workout "
          "read:profile read:body_measurement")
CONFIG = Path(os.environ.get("WHOOP_MCP_HOME", "~/.config/whoop-mcp")).expanduser()
LOGIN_HINT = f"Run this in a terminal: {sys.executable} {Path(__file__).resolve()} login"
MAX_DAYS = 366

http = httpx.Client(timeout=30)


# ---------- saved credentials and tokens (readable only by you) ----------

def load(name):
    try:
        return json.loads((CONFIG / name).read_text())
    except FileNotFoundError:
        return None


def save(name, data):
    CONFIG.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = CONFIG / f".{name}.{secrets.token_hex(4)}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.replace(tmp, CONFIG / name)


@contextmanager
def token_lock():
    """WHOOP refresh tokens are single use, so only one process may refresh."""
    CONFIG.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(CONFIG / "lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def request_token(**fields):
    creds = load("credentials.json")
    if not creds:
        raise ToolError(f"WHOOP is not connected. {LOGIN_HINT}")
    try:
        r = http.post(TOKEN_URL, data={**fields, **creds})
    except httpx.HTTPError as e:
        raise ToolError(f"Could not reach WHOOP: {type(e).__name__}") from e
    if r.status_code in (400, 401, 403):
        raise ToolError(f"WHOOP rejected the login (HTTP {r.status_code}). {LOGIN_HINT}")
    if r.status_code != 200:
        raise ToolError(f"WHOOP login service returned HTTP {r.status_code}. Try again later.")
    t = r.json()
    token = {
        "access_token": t["access_token"],
        "refresh_token": t.get("refresh_token"),
        "expires_at": time.time() + t.get("expires_in", 3600),
    }
    save("token.json", token)
    return token


def access_token(rejected=None):
    """Return a valid token, refreshing if it expired or WHOOP rejected it."""
    def usable(t):
        return t and t["expires_at"] > time.time() + 60 and t["access_token"] != rejected

    token = load("token.json")
    if usable(token):
        return token["access_token"]
    with token_lock():
        token = load("token.json")  # another process may have just refreshed
        if usable(token):
            return token["access_token"]
        if not token or not token.get("refresh_token"):
            raise ToolError(f"WHOOP is not connected. {LOGIN_HINT}")
        return request_token(grant_type="refresh_token", scope="offline",
                             refresh_token=token["refresh_token"])["access_token"]


# ---------- WHOOP API ----------

def api(path, params=None):
    token = access_token()
    refreshed = False
    for attempt in range(4):
        try:
            r = http.get(API + path, params=params,
                         headers={"Authorization": f"Bearer {token}"})
        except httpx.HTTPError as e:
            raise ToolError(f"Could not reach WHOOP: {type(e).__name__}") from e
        if r.status_code == 401 and not refreshed:
            token, refreshed = access_token(rejected=token), True
            continue
        if r.status_code == 429 and attempt < 3:
            try:
                wait = float(r.headers.get("X-RateLimit-Reset", 5))
            except ValueError:
                wait = 5
            if wait <= 60:
                time.sleep(max(wait, 1))
                continue
        break
    if r.status_code == 200:
        return r.json()
    if r.status_code == 429:
        raise ToolError("WHOOP's rate limit was reached. Try again later.")
    if r.status_code in (401, 403):
        raise ToolError(f"WHOOP denied access (HTTP {r.status_code}). {LOGIN_HINT}")
    raise ToolError(f"WHOOP returned HTTP {r.status_code} for {path}.")


def collect(path, start, end):
    """Fetch every page of a collection."""
    records, params = [], {"limit": 25, "start": start, "end": end}
    while True:
        page = api(path, params)
        records += page.get("records") or []
        if not page.get("next_token"):
            return records
        params = {**params, "nextToken": page["next_token"]}


def window(days, start_date, end_date):
    """Turn tool arguments into a UTC range covering whole local days."""
    try:
        last = date.fromisoformat(end_date) if end_date else date.today()
        first = date.fromisoformat(start_date) if start_date else last - timedelta(days=days - 1)
    except ValueError as e:
        raise ToolError("Dates must look like 2026-01-31.") from e
    if first > last:
        raise ToolError("The start date is after the end date (or days is below 1).")
    if (last - first).days >= MAX_DAYS:
        raise ToolError(f"Ask for at most {MAX_DAYS} days at a time.")

    def utc(d):
        local_midnight = datetime(d.year, d.month, d.day).astimezone()
        return local_midnight.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return utc(first), utc(last + timedelta(days=1))


# ---------- turning raw records into readable ones ----------

def local(ts, offset):
    if not ts:
        return None
    t = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    if offset:
        t = t.astimezone(datetime.strptime(offset.replace("Z", "+0000"), "%z").tzinfo)
    return t.isoformat(timespec="minutes")


def rnd(x, digits=1):
    return None if x is None else round(x, digits)


def per(ms, unit):
    return None if ms is None else round(ms / unit, 2 if unit == 3_600_000 else 1)


def hours(ms):
    return per(ms, 3_600_000)


def calories(kj):
    return None if kj is None else round(kj / 4.184)


def fmt_recovery(r):
    s = r.get("score") or {}
    return {
        "cycle_id": r["cycle_id"], "recorded_at_utc": r.get("created_at"),
        "score_state": r.get("score_state"),
        "recovery_percent": s.get("recovery_score"),
        "hrv_rmssd_ms": rnd(s.get("hrv_rmssd_milli")),
        "resting_heart_rate": s.get("resting_heart_rate"),
        "spo2_percent": rnd(s.get("spo2_percentage")),
        "skin_temp_celsius": rnd(s.get("skin_temp_celsius")),
        "still_calibrating": s.get("user_calibrating"),
    }


def fmt_sleep(r):
    s = r.get("score") or {}
    st, need = s.get("stage_summary") or {}, s.get("sleep_needed") or {}
    stages = [st.get(f"total_{k}_sleep_time_milli") for k in ("light", "slow_wave", "rem")]
    needed = [need.get(k) for k in ("baseline_milli", "need_from_sleep_debt_milli",
                                    "need_from_recent_strain_milli", "need_from_recent_nap_milli")]
    return {
        "id": r["id"], "cycle_id": r.get("cycle_id"), "nap": r.get("nap"),
        "start": local(r.get("start"), r.get("timezone_offset")),
        "end": local(r.get("end"), r.get("timezone_offset")),
        "score_state": r.get("score_state"),
        "asleep_hours": None if None in stages else hours(sum(stages)),
        "needed_hours": None if None in needed else hours(sum(needed)),
        "in_bed_hours": hours(st.get("total_in_bed_time_milli")),
        "awake_hours": hours(st.get("total_awake_time_milli")),
        "light_hours": hours(stages[0]), "deep_hours": hours(stages[1]), "rem_hours": hours(stages[2]),
        "disturbances": st.get("disturbance_count"),
        "performance_percent": rnd(s.get("sleep_performance_percentage")),
        "consistency_percent": rnd(s.get("sleep_consistency_percentage")),
        "efficiency_percent": rnd(s.get("sleep_efficiency_percentage")),
        "respiratory_rate": rnd(s.get("respiratory_rate")),
    }


def fmt_workout(r):
    s = r.get("score") or {}
    zones = s.get("zone_durations") or {}
    return {
        "id": r["id"], "sport": r.get("sport_name"),
        "start": local(r.get("start"), r.get("timezone_offset")),
        "end": local(r.get("end"), r.get("timezone_offset")),
        "score_state": r.get("score_state"),
        "strain": rnd(s.get("strain")),
        "average_heart_rate": s.get("average_heart_rate"),
        "max_heart_rate": s.get("max_heart_rate"),
        "calories": calories(s.get("kilojoule")),
        "distance_meters": rnd(s.get("distance_meter")),
        "altitude_gain_meters": rnd(s.get("altitude_gain_meter")),
        "minutes_in_hr_zone": {str(i): per(zones.get(f"zone_{n}_milli"), 60_000) for i, n in
                               enumerate(("zero", "one", "two", "three", "four", "five"))},
    }


def fmt_cycle(r):
    s = r.get("score") or {}
    return {
        "cycle_id": r["id"],
        "start": local(r.get("start"), r.get("timezone_offset")),
        "end": local(r.get("end"), r.get("timezone_offset")),
        "in_progress": not r.get("end"),
        "score_state": r.get("score_state"),
        "strain": rnd(s.get("strain")),
        "calories": calories(s.get("kilojoule")),
        "steps": r.get("step_count"),
        "average_heart_rate": s.get("average_heart_rate"),
        "max_heart_rate": s.get("max_heart_rate"),
    }


# ---------- MCP tools (all read-only) ----------

mcp = MCPServer("whoop", log_level="WARNING", instructions=(
    "Read-only access to the user's own WHOOP data. Start with get_daily_summary for "
    "trends or 'how am I doing' questions. Every tool takes `days` (counting back from "
    "today) or start_date/end_date as YYYY-MM-DD. A WHOOP cycle runs from one sleep to "
    "the next, not midnight to midnight. A null value means WHOOP has no score yet."))


@mcp.tool()
def get_daily_summary(days: int = 7, start_date: str | None = None,
                      end_date: str | None = None) -> list[dict]:
    """One row per WHOOP day, newest first: recovery, HRV, resting heart rate, sleep and strain."""
    w = window(days, start_date, end_date)
    recovery = {r["cycle_id"]: fmt_recovery(r) for r in collect("/v2/recovery", *w)}
    sleep = {r.get("cycle_id"): fmt_sleep(r) for r in collect("/v2/activity/sleep", *w)
             if not r.get("nap")}
    rows = []
    for c in map(fmt_cycle, collect("/v2/cycle", *w)):
        r, s = recovery.get(c["cycle_id"], {}), sleep.get(c["cycle_id"], {})
        rows.append({
            "date": (s.get("end") or c["start"])[:10],  # the day you woke up
            "in_progress": c["in_progress"],
            **{k: r.get(k) for k in ("recovery_percent", "hrv_rmssd_ms", "resting_heart_rate",
                                     "spo2_percent", "skin_temp_celsius")},
            **{f"sleep_{k}": s.get(k) for k in ("asleep_hours", "needed_hours", "deep_hours",
                                                "rem_hours", "performance_percent")},
            **{k: c[k] for k in ("strain", "calories", "steps", "average_heart_rate")},
        })
    return rows


@mcp.tool()
def get_recovery(days: int = 7, start_date: str | None = None,
                 end_date: str | None = None) -> list[dict]:
    """Recovery scores with HRV, resting heart rate, blood oxygen and skin temperature."""
    return [fmt_recovery(r) for r in collect("/v2/recovery", *window(days, start_date, end_date))]


@mcp.tool()
def get_sleep(days: int = 7, start_date: str | None = None,
              end_date: str | None = None) -> list[dict]:
    """Sleeps and naps with stages, sleep need, efficiency and respiratory rate."""
    return [fmt_sleep(r) for r in collect("/v2/activity/sleep", *window(days, start_date, end_date))]


@mcp.tool()
def get_workouts(days: int = 7, start_date: str | None = None,
                 end_date: str | None = None) -> list[dict]:
    """Workouts with sport, strain, heart rate, calories, distance and heart rate zones."""
    return [fmt_workout(r) for r in collect("/v2/activity/workout", *window(days, start_date, end_date))]


@mcp.tool()
def get_cycles(days: int = 7, start_date: str | None = None,
               end_date: str | None = None) -> list[dict]:
    """Daily WHOOP cycles with day strain, calories, steps and heart rate."""
    return [fmt_cycle(r) for r in collect("/v2/cycle", *window(days, start_date, end_date))]


@mcp.tool()
def get_profile() -> dict:
    """The user's first name, height, weight and max heart rate."""
    return {"first_name": api("/v2/user/profile/basic").get("first_name"),
            **api("/v2/user/measurement/body")}


# ---------- login and logout ----------

def wait_for_code(state, timeout=300):
    result = {}

    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def do_GET(self):
            url = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            ok = url.path == "/callback" and secrets.compare_digest(
                q.get("state", "").encode(), state.encode())
            if ok:
                result.update(q)
            message = ("WHOOP is connected. You can close this tab." if ok and "code" in q
                       else "Login did not complete. Check the terminal.")
            self.send_response(200 if ok else 400)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(message.encode())

        def log_message(self, *args):
            pass

    # Threaded because browsers open idle connections that would block a single thread.
    with ThreadingHTTPServer(("127.0.0.1", PORT), Handler) as server:
        server.timeout = 1
        deadline = time.time() + timeout
        while not result and time.time() < deadline:
            server.handle_request()
    return result


def port_in_use():
    try:
        socket.create_connection(("localhost", PORT), timeout=1).close()
        return True
    except OSError:
        return False


def login():
    if port_in_use():
        sys.exit(f"Another program is using port {PORT}. Stop it, then run login again.")
    creds = load("credentials.json")
    if not creds or input("Use the saved WHOOP app credentials? [Y/n] ").strip().lower() == "n":
        print(f"\nFrom your app at https://developer-dashboard.whoop.com\n"
              f"(its redirect URL must be exactly {REDIRECT_URI})\n")
        creds = {"client_id": input("Client ID: ").strip(),
                 "client_secret": getpass.getpass("Client Secret (hidden as you type): ").strip()}
        if not all(creds.values()):
            sys.exit("Both values are needed.")
        save("credentials.json", creds)
    state = secrets.token_hex(4)  # WHOOP requires exactly 8 characters
    url = AUTH_URL + "?" + urlencode({
        "response_type": "code", "client_id": creds["client_id"],
        "redirect_uri": REDIRECT_URI, "scope": SCOPES, "state": state})
    print(f"\nOpening your browser. If nothing opens, visit:\n{url}\n")
    webbrowser.open(url)
    answer = wait_for_code(state)
    if "code" not in answer:
        sys.exit("Login failed: " + (answer.get("error_description") or answer.get("error")
                                     or "timed out waiting for the browser."))
    try:
        with token_lock():
            request_token(grant_type="authorization_code", code=answer["code"],
                          redirect_uri=REDIRECT_URI)
        name = api("/v2/user/profile/basic").get("first_name")
    except ToolError as e:
        sys.exit(f"Login failed: {e}\nIf it keeps failing, answer 'n' to re-enter the credentials.")
    print(f"Connected to WHOOP as {name}.")


def logout():
    try:
        r = http.delete(API + "/v2/user/access",
                        headers={"Authorization": f"Bearer {access_token()}"})
        print("WHOOP access revoked." if r.is_success else
              f"WHOOP did not confirm the revoke (HTTP {r.status_code}).")
    except (ToolError, httpx.HTTPError) as e:
        print(f"Could not revoke access at WHOOP: {e}")
    (CONFIG / "token.json").unlink(missing_ok=True)
    print(f"Saved token deleted. Your app credentials are still in {CONFIG}/credentials.json.")


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "serve"
    actions = {"login": login, "logout": logout, "serve": lambda: mcp.run("stdio")}
    if command not in actions:
        sys.exit(__doc__)
    actions[command]()
