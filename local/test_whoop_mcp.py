"""Tests against a fake WHOOP. No network or real account needed."""
import asyncio
import socket
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from mcp import Client, StdioServerParameters

import whoop_mcp as w

H = 3_600_000
CYCLE = {"id": 1, "start": "2026-01-02T04:00:00.000Z", "end": None, "timezone_offset": "-05:00",
         "score_state": "SCORED", "step_count": 9000,
         "score": {"strain": 10.55, "kilojoule": 8368, "average_heart_rate": 70, "max_heart_rate": 150}}
RECOVERY = {"cycle_id": 1, "sleep_id": "s", "created_at": "2026-01-02T12:00:00.000Z", "score_state": "SCORED",
            "score": {"recovery_score": 66, "resting_heart_rate": 50, "hrv_rmssd_milli": 80.123}}
SLEEP = {"id": "s", "cycle_id": 1, "nap": False, "start": "2026-01-02T04:00:00.000Z",
         "end": "2026-01-02T12:00:00.000Z", "timezone_offset": "-05:00", "score_state": "SCORED",
         "score": {"stage_summary": {"total_in_bed_time_milli": 8 * H, "total_awake_time_milli": H,
                                     "total_light_sleep_time_milli": 4 * H, "total_slow_wave_sleep_time_milli": H,
                                     "total_rem_sleep_time_milli": 2 * H},
                   "sleep_needed": {"baseline_milli": 8 * H, "need_from_sleep_debt_milli": H,
                                    "need_from_recent_strain_milli": 0, "need_from_recent_nap_milli": -H}}}
NAP = {**SLEEP, "id": "n", "nap": True}
WORKOUT = {"id": "w", "sport_name": "running", "start": "2026-01-02T20:00:00.000Z", "timezone_offset": "Z",
           "end": "2026-01-02T21:00:00.000Z", "score_state": "PENDING_SCORE"}


class Fake:
    def __init__(self):
        self.valid, self.refresh, self.refreshes, self.calls = "a0", "r0", 0, []
        self.rate_limited = 0
        self.data = {"/v2/cycle": [CYCLE], "/v2/recovery": [RECOVERY],
                     "/v2/activity/sleep": [NAP, SLEEP, NAP], "/v2/activity/workout": [WORKOUT]}

    def __call__(self, req):
        if str(req.url) == w.TOKEN_URL:
            form = {k: v[0] for k, v in parse_qs(req.content.decode()).items()}
            assert form["client_id"] == "id" and form["client_secret"] == "secret"
            if form["grant_type"] == "refresh_token":
                time.sleep(0.05)
                if form["refresh_token"] != self.refresh:
                    return httpx.Response(400)
            else:
                assert form["code"] == "thecode" and form["redirect_uri"] == w.REDIRECT_URI
            self.refreshes += 1
            self.valid, self.refresh = f"a{self.refreshes}", f"r{self.refreshes}"
            return httpx.Response(200, json={"access_token": self.valid, "refresh_token": self.refresh,
                                             "expires_in": 3600})
        if req.headers["authorization"] != f"Bearer {self.valid}":
            return httpx.Response(401)
        if self.rate_limited:
            self.rate_limited -= 1
            return httpx.Response(429, headers={"X-RateLimit-Reset": "1"})
        path = req.url.path.removeprefix("/developer")
        self.calls.append((path, dict(req.url.params)))
        if path == "/v2/user/profile/basic":
            return httpx.Response(200, json={"first_name": "Sam", "email": "x@example.com"})
        if path == "/v2/user/measurement/body":
            return httpx.Response(200, json={"height_meter": 1.8})
        if path not in self.data:
            return httpx.Response(404)
        i, rows = int(req.url.params.get("nextToken", 0)), self.data[path]
        return httpx.Response(200, json={"records": rows[i:i + 1],
                                         "next_token": str(i + 1) if i + 1 < len(rows) else None})


@pytest.fixture
def fake(tmp_path, monkeypatch):
    f = Fake()
    monkeypatch.setattr(w, "CONFIG", tmp_path / "cfg")
    monkeypatch.setattr(w, "http", httpx.Client(transport=httpx.MockTransport(f)))
    w.save("credentials.json", {"client_id": "id", "client_secret": "secret"})
    w.save("token.json", {"access_token": "a0", "refresh_token": "r0", "expires_at": time.time() + 3600})
    return f


@pytest.fixture
def port(monkeypatch):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        free = s.getsockname()[1]
    monkeypatch.setattr(w, "PORT", free)
    return free


def expire():
    w.save("token.json", {**w.load("token.json"), "expires_at": 0})


def test_daily_summary_joins_and_ignores_naps(fake):
    [row] = w.get_daily_summary()
    assert row["date"] == "2026-01-02" and row["in_progress"]
    assert row["recovery_percent"] == 66 and row["hrv_rmssd_ms"] == 80.1
    assert row["sleep_asleep_hours"] == 7 and row["sleep_needed_hours"] == 8
    assert row["calories"] == 2000 and row["steps"] == 9000


def test_all_pages_are_fetched(fake):
    assert [s["id"] for s in w.get_sleep()] == ["n", "s", "n"]


def test_unscored_workout_has_nulls(fake):
    [x] = w.get_workouts()
    assert x["sport"] == "running" and x["strain"] is None and x["start"].endswith("+00:00")


def test_profile_leaves_out_email(fake):
    assert w.get_profile() == {"first_name": "Sam", "height_meter": 1.8}


def test_expired_token_refreshes_and_rotates(fake):
    expire()
    w.get_cycles()
    assert w.load("token.json")["refresh_token"] == "r1"
    expire()
    w.get_cycles()
    assert fake.refreshes == 2


def test_rejected_token_refreshes(fake):
    fake.valid = "other"
    assert len(w.get_cycles()) == 1 and fake.refreshes == 1


def test_simultaneous_requests_refresh_once(fake):
    expire()
    with ThreadPoolExecutor(8) as pool:
        assert all(len(r) == 1 for r in pool.map(lambda _: w.get_cycles(), range(8)))
    assert fake.refreshes == 1


def test_dead_refresh_token_says_to_log_in(fake):
    expire()
    fake.refresh = "gone"
    with pytest.raises(w.ToolError, match="login"):
        w.get_cycles()


def test_rate_limit_retries(fake):
    fake.rate_limited = 1
    assert len(w.get_cycles()) == 1


@pytest.mark.parametrize("kw", [{"days": 0}, {"days": 9999}, {"start_date": "nope"},
                                {"start_date": "2026-02-01", "end_date": "2026-01-01"}])
def test_bad_dates(fake, kw):
    with pytest.raises(w.ToolError):
        w.get_cycles(**kw)
    assert not fake.calls


def test_files_are_private(fake):
    assert (w.CONFIG / "token.json").stat().st_mode & 0o777 == 0o600
    assert w.CONFIG.stat().st_mode & 0o777 == 0o700


def test_login_flow(fake, port, monkeypatch, capsys):
    (w.CONFIG / "token.json").unlink()
    statuses = []

    def browser(url):
        q = parse_qs(urlparse(url).query)
        assert "offline" in q["scope"][0] and len(q["state"][0]) == 8

        def visit():
            for state in ("forged00", q["state"][0]):
                for _ in range(50):
                    try:
                        r = httpx.get(f"http://127.0.0.1:{w.PORT}/callback",
                                      params={"state": state, "code": "thecode"})
                        statuses.append(r.status_code)
                        break
                    except httpx.ConnectError:
                        time.sleep(0.05)
        threading.Thread(target=visit).start()

    monkeypatch.setattr(w.webbrowser, "open", browser)
    monkeypatch.setattr("builtins.input", lambda _: "")
    w.login()
    assert statuses[0] == 400
    assert "Connected to WHOOP as Sam" in capsys.readouterr().out
    assert w.load("token.json")["access_token"] == "a1"


def test_login_stops_if_port_is_taken(fake, port, monkeypatch):
    monkeypatch.setattr(w.webbrowser, "open", lambda url: pytest.fail("opened browser"))
    with socket.create_server(("127.0.0.1", port)):
        with pytest.raises(SystemExit, match="Another program"):
            w.login()


def test_idle_browser_connection_does_not_block_login(port):
    def visit():
        time.sleep(0.2)
        with socket.create_connection(("127.0.0.1", port)):
            time.sleep(0.1)
            httpx.get(f"http://127.0.0.1:{port}/callback?state=abcdefgh&code=x", timeout=3)
    threading.Thread(target=visit).start()
    start = time.time()
    assert w.wait_for_code("abcdefgh", timeout=8)["code"] == "x"
    assert time.time() - start < 3


def test_real_stdio_server(tmp_path):
    """Start the server the way Claude does, before any login."""
    async def go():
        params = StdioServerParameters(command=sys.executable, args=[str(Path(w.__file__).resolve())],
                                       env={"WHOOP_MCP_HOME": str(tmp_path)})
        async with Client(params) as c:
            tools = {t.name for t in (await c.list_tools()).tools}
            return tools, await c.call_tool("get_recovery", {"days": 3})
    tools, result = asyncio.run(asyncio.wait_for(go(), 30))
    assert tools == {"get_daily_summary", "get_recovery", "get_sleep", "get_workouts",
                     "get_cycles", "get_profile"}
    assert result.is_error and "not connected" in result.content[0].text
