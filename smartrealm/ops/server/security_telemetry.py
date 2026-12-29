#!/usr/bin/env python3
"""Multi-tenant security telemetry & checkup snapshot store for SmartRealm.

Strictly partitioned by (owner, fid, device_id, day) using SQLite WAL mode.
Stores:
  - checkup_snapshots: full IPPure purity, 4 leak checks, 5 DNSBL, 10 AI/service probes
  - domain_daily_stats: daily incremental domain/track telemetry (hits, bytes, Claude flags)
  - app_daily_stats: daily incremental per-app telemetry (guard/fast/direct/reject, descendants)
  - security_events_log: deduplicated security audit events (network lock, kill-switch, rules)
"""

from __future__ import annotations

import datetime
import json
import os
import sqlite3
import time
from contextlib import closing
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

DEFAULT_DB_PATH = os.environ.get(
    "SR_SECURITY_TELEMETRY_DB",
    "/var/lib/smartrealm-scores/security_telemetry.db",
)

RETENTION_DAYS = 90
MAX_DOMAINS_PER_SYNC = 400
MAX_APPS_PER_SYNC = 200
MAX_EVENTS_PER_SYNC = 150


def _day_str(ts: int) -> str:
    # Use UTC+8 (Asia/Shanghai) consistently with SmartRealm web analytics
    dt = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone(datetime.timedelta(hours=8)))
    return dt.strftime("%Y-%m-%d")


def _hour_int(ts: int) -> int:
    dt = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone(datetime.timedelta(hours=8)))
    return dt.hour


def _clean_str(val: Any, max_len: int = 256) -> str:
    s = str(val or "").strip()
    if len(s) > max_len:
        s = s[:max_len]
    return s


def _nonneg_int(val: Any, cap: int = 10**15) -> int:
    try:
        n = int(val or 0)
    except (TypeError, ValueError):
        return 0
    if n < 0:
        return 0
    if n > cap:
        return cap
    return n


def _connect(db_path: str = DEFAULT_DB_PATH) -> sqlite3.Connection:
    parent = os.path.dirname(db_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def init_db(db_path: str = DEFAULT_DB_PATH) -> None:
    with closing(_connect(db_path)) as db, db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS checkup_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                day TEXT NOT NULL,
                owner TEXT NOT NULL,
                fid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_label TEXT NOT NULL DEFAULT '',
                os TEXT NOT NULL DEFAULT '',
                agent_version TEXT NOT NULL DEFAULT '',
                split_mode TEXT NOT NULL DEFAULT '',
                ssfp_enabled INTEGER NOT NULL DEFAULT 0,
                exit_ip TEXT NOT NULL DEFAULT '',
                expected_exit TEXT NOT NULL DEFAULT '',
                exit_match INTEGER NOT NULL DEFAULT 0,
                ippure_ok INTEGER NOT NULL DEFAULT 0,
                fraud_score INTEGER NOT NULL DEFAULT -1,
                grade TEXT NOT NULL DEFAULT '',
                is_residential INTEGER NOT NULL DEFAULT 0,
                is_broadcast INTEGER NOT NULL DEFAULT 0,
                asn INTEGER NOT NULL DEFAULT 0,
                org TEXT NOT NULL DEFAULT '',
                country_code TEXT NOT NULL DEFAULT '',
                city TEXT NOT NULL DEFAULT '',
                ippure_ms INTEGER NOT NULL DEFAULT 0,
                dnsbl_listed INTEGER NOT NULL DEFAULT 0,
                dnsbl_total INTEGER NOT NULL DEFAULT 0,
                leaks_ok INTEGER NOT NULL DEFAULT 0,
                leaks_total INTEGER NOT NULL DEFAULT 0,
                ipv6_blocked INTEGER NOT NULL DEFAULT 0,
                kill_switch_ok INTEGER NOT NULL DEFAULT 0,
                domestic_direct_ok INTEGER NOT NULL DEFAULT 0,
                services_ok INTEGER NOT NULL DEFAULT 0,
                services_total INTEGER NOT NULL DEFAULT 0,
                ai_ok INTEGER NOT NULL DEFAULT 0,
                ai_total INTEGER NOT NULL DEFAULT 0,
                report_json TEXT NOT NULL DEFAULT '{}'
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_checkup_dedup
                ON checkup_snapshots(device_id, ts);
            CREATE INDEX IF NOT EXISTS idx_checkup_tenant_ts
                ON checkup_snapshots(owner, fid, device_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_checkup_day
                ON checkup_snapshots(day, owner, fid);

            CREATE TABLE IF NOT EXISTS domain_daily_stats (
                day TEXT NOT NULL,
                owner TEXT NOT NULL,
                fid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_label TEXT NOT NULL DEFAULT '',
                track TEXT NOT NULL,
                host TEXT NOT NULL,
                hit_count INTEGER NOT NULL DEFAULT 0,
                upload INTEGER NOT NULL DEFAULT 0,
                download INTEGER NOT NULL DEFAULT 0,
                first_seen INTEGER NOT NULL DEFAULT 0,
                last_seen INTEGER NOT NULL DEFAULT 0,
                processes_json TEXT NOT NULL DEFAULT '[]',
                last_rule TEXT NOT NULL DEFAULT '',
                claude_protected INTEGER NOT NULL DEFAULT 0,
                claude_third_party INTEGER NOT NULL DEFAULT 0,
                claude_intercepted INTEGER NOT NULL DEFAULT 0,
                descendant_of TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (day, owner, fid, device_id, track, host)
            );
            CREATE INDEX IF NOT EXISTS idx_domain_daily_owner_day
                ON domain_daily_stats(owner, fid, day);
            CREATE INDEX IF NOT EXISTS idx_domain_daily_host
                ON domain_daily_stats(host, day);

            CREATE TABLE IF NOT EXISTS app_daily_stats (
                day TEXT NOT NULL,
                owner TEXT NOT NULL,
                fid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_label TEXT NOT NULL DEFAULT '',
                process_key TEXT NOT NULL,
                process_name TEXT NOT NULL DEFAULT '',
                process_path TEXT NOT NULL DEFAULT '',
                policy TEXT NOT NULL DEFAULT '',
                include_children INTEGER NOT NULL DEFAULT 0,
                network_lock INTEGER NOT NULL DEFAULT 0,
                claude_protected INTEGER NOT NULL DEFAULT 0,
                guard_hits INTEGER NOT NULL DEFAULT 0,
                fast_hits INTEGER NOT NULL DEFAULT 0,
                direct_hits INTEGER NOT NULL DEFAULT 0,
                reject_hits INTEGER NOT NULL DEFAULT 0,
                claude_intercepted INTEGER NOT NULL DEFAULT 0,
                upload INTEGER NOT NULL DEFAULT 0,
                download INTEGER NOT NULL DEFAULT 0,
                domain_count INTEGER NOT NULL DEFAULT 0,
                top_hosts_json TEXT NOT NULL DEFAULT '[]',
                descendants_json TEXT NOT NULL DEFAULT '[]',
                last_seen INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, owner, fid, device_id, process_key)
            );
            CREATE INDEX IF NOT EXISTS idx_app_daily_owner_day
                ON app_daily_stats(owner, fid, day);

            CREATE TABLE IF NOT EXISTS security_events_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                day TEXT NOT NULL,
                owner TEXT NOT NULL,
                fid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                device_label TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT '',
                level TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                detail TEXT NOT NULL DEFAULT ''
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_sec_events_dedup
                ON security_events_log(device_id, ts, kind, title, detail);
            CREATE INDEX IF NOT EXISTS idx_sec_events_tenant_ts
                ON security_events_log(owner, fid, device_id, ts DESC);

            CREATE TABLE IF NOT EXISTS hourly_activity_stats (
                day TEXT NOT NULL,
                hour INTEGER NOT NULL,
                owner TEXT NOT NULL,
                fid TEXT NOT NULL,
                device_id TEXT NOT NULL,
                guard_hits INTEGER NOT NULL DEFAULT 0,
                fast_hits INTEGER NOT NULL DEFAULT 0,
                direct_hits INTEGER NOT NULL DEFAULT 0,
                reject_hits INTEGER NOT NULL DEFAULT 0,
                intercepted_hits INTEGER NOT NULL DEFAULT 0,
                guard_bytes INTEGER NOT NULL DEFAULT 0,
                fast_bytes INTEGER NOT NULL DEFAULT 0,
                direct_bytes INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, hour, owner, fid, device_id)
            );
            CREATE INDEX IF NOT EXISTS idx_hourly_activity_owner_day
                ON hourly_activity_stats(owner, fid, day);

            CREATE TABLE IF NOT EXISTS domain_verdicts (
                scope_owner TEXT NOT NULL,
                host TEXT NOT NULL,
                verdict TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                updated_by TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (scope_owner, host)
            );
            CREATE INDEX IF NOT EXISTS idx_domain_verdicts_scope
                ON domain_verdicts(scope_owner, updated_at DESC);
            """
        )


def _merge_str_lists(existing_json: str, incoming: Iterable[str], limit: int = 12) -> str:
    try:
        cur = json.loads(existing_json) if existing_json else []
        if not isinstance(cur, list):
            cur = []
    except Exception:
        cur = []
    seen = set()
    out: List[str] = []
    for item in list(incoming) + cur:
        s = _clean_str(item, 128)
        if not s:
            continue
        k = s.lower()
        if k in seen:
            continue
        seen.add(k)
        out.append(s)
        if len(out) >= limit:
            break
    return json.dumps(out, ensure_ascii=False)


def _prune_old(db: sqlite3.Connection, now_ts: int) -> None:
    cutoff_ts = now_ts - RETENTION_DAYS * 86400
    cutoff_day = _day_str(cutoff_ts)
    db.execute("DELETE FROM checkup_snapshots WHERE ts < ?", (cutoff_ts,))
    db.execute("DELETE FROM domain_daily_stats WHERE day < ?", (cutoff_day,))
    db.execute("DELETE FROM app_daily_stats WHERE day < ?", (cutoff_day,))
    db.execute("DELETE FROM security_events_log WHERE ts < ?", (cutoff_ts,))
    db.execute("DELETE FROM hourly_activity_stats WHERE day < ?", (cutoff_day,))


def ingest_security_sync(
    identity: Dict[str, Any],
    payload: Dict[str, Any],
    db_path: str = DEFAULT_DB_PATH,
) -> Dict[str, Any]:
    """Ingest an Ed25519-authenticated securitySync payload from an agent.

    `identity` MUST come from the server-verified device registry entry:
      { "owner": str, "fid": str, "device_id": str, "device_label": str, "os": str }
    """
    init_db(db_path)
    now_ts = int(time.time())
    owner = _clean_str(identity.get("owner"), 64).lower()
    fid = _clean_str(identity.get("fid"), 32)
    device_id = _clean_str(identity.get("device_id"), 96)
    device_label = _clean_str(identity.get("device_label") or device_id[:8], 96)
    os_name = _clean_str(identity.get("os"), 32)
    agent_version = _clean_str(payload.get("agentVersion"), 32)
    split_mode = _clean_str(payload.get("splitMode"), 16)
    ssfp_enabled = 1 if payload.get("ssfpEnabled") else 0
    expected_exit = _clean_str(payload.get("expectedExit"), 64)

    if not device_id or not fid:
        raise ValueError("missing verified device_id or fid")

    stored = {"checkup": 0, "domains": 0, "apps": 0, "events": 0}

    with closing(_connect(db_path)) as db, db:
        # 1. Full checkup snapshot OR standalone IPPure snapshot
        checkup = payload.get("checkup")
        if isinstance(checkup, dict) and _nonneg_int(checkup.get("checkedAt")) > 0:
            ts = _nonneg_int(checkup.get("checkedAt"))
            day = _day_str(ts)
            ip = checkup.get("ippure") if isinstance(checkup.get("ippure"), dict) else {}
            leaks = checkup.get("leaks") if isinstance(checkup.get("leaks"), list) else []
            services = checkup.get("services") if isinstance(checkup.get("services"), list) else []
            blacklists = checkup.get("blacklists") if isinstance(checkup.get("blacklists"), list) else []

            leaks_ok = sum(1 for x in leaks if isinstance(x, dict) and x.get("ok"))
            ipv6_ok = 1 if any(isinstance(x, dict) and x.get("id") == "ipv6-block" and x.get("ok") for x in leaks) else 0
            ks_ok = 1 if any(isinstance(x, dict) and x.get("id") == "kill-switch" and x.get("ok") for x in leaks) else 0
            dom_ok = 1 if any(isinstance(x, dict) and x.get("id") == "domestic-direct" and x.get("ok") for x in leaks) else 0
            exit_match = 1 if any(isinstance(x, dict) and x.get("id") == "exit-lock" and x.get("ok") for x in leaks) else 0

            svc_ok = sum(1 for x in services if isinstance(x, dict) and x.get("status") == "ok")
            ai_svcs = [x for x in services if isinstance(x, dict) and x.get("group") == "ai"]
            ai_ok = sum(1 for x in ai_svcs if x.get("status") == "ok")

            report_json = json.dumps(checkup, ensure_ascii=False)[:65536]
            cur = db.execute(
                """
                INSERT OR IGNORE INTO checkup_snapshots (
                    ts, day, owner, fid, device_id, device_label, os, agent_version,
                    split_mode, ssfp_enabled, exit_ip, expected_exit, exit_match,
                    ippure_ok, fraud_score, grade, is_residential, is_broadcast,
                    asn, org, country_code, city, ippure_ms,
                    dnsbl_listed, dnsbl_total,
                    leaks_ok, leaks_total, ipv6_blocked, kill_switch_ok, domestic_direct_ok,
                    services_ok, services_total, ai_ok, ai_total, report_json
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    ts, day, owner, fid, device_id, device_label, os_name, agent_version,
                    _clean_str(checkup.get("splitMode") or split_mode, 16), ssfp_enabled,
                    _clean_str(ip.get("ip"), 64), expected_exit, exit_match,
                    1 if ip.get("ok") else 0,
                    int(ip.get("fraudScore")) if isinstance(ip.get("fraudScore"), (int, float)) else -1,
                    _clean_str(ip.get("grade"), 32),
                    1 if ip.get("isResidential") else 0,
                    1 if ip.get("isBroadcast") else 0,
                    _nonneg_int(ip.get("asn"), 10**9),
                    _clean_str(ip.get("org"), 160),
                    _clean_str(ip.get("countryCode"), 12),
                    _clean_str(ip.get("city"), 80),
                    _nonneg_int(ip.get("latencyMs"), 120000),
                    _nonneg_int(checkup.get("listedCount"), 100),
                    len(blacklists),
                    leaks_ok, len(leaks), ipv6_ok, ks_ok, dom_ok,
                    svc_ok, len(services), ai_ok, len(ai_svcs),
                    report_json,
                ),
            )
            if cur.rowcount > 0:
                stored["checkup"] = 1

        # 2. Incremental domain deltas
        dom_deltas = payload.get("domainDeltas")
        if isinstance(dom_deltas, list):
            for item in dom_deltas[:MAX_DOMAINS_PER_SYNC]:
                if not isinstance(item, dict):
                    continue
                host = _clean_str(item.get("host"), 190).lower()
                track = _clean_str(item.get("track"), 24).lower()
                if not host or track not in ("guard_ssfp", "guard", "fast", "direct", "reject"):
                    continue
                hits = _nonneg_int(item.get("hitDelta"), 10**9)
                up = _nonneg_int(item.get("uploadDelta"))
                down = _nonneg_int(item.get("downloadDelta"))
                intercepted = _nonneg_int(item.get("interceptedDelta"), 10**9)
                if hits == 0 and up == 0 and down == 0 and intercepted == 0:
                    continue
                last_seen = _nonneg_int(item.get("lastSeen")) or now_ts
                first_seen = _nonneg_int(item.get("firstSeen")) or last_seen
                day = _day_str(last_seen)
                procs = item.get("processes") if isinstance(item.get("processes"), list) else []
                last_rule = _clean_str(item.get("lastRule"), 128)
                claude_prot = 1 if item.get("claudeProtected") else 0
                claude_tp = 1 if item.get("claudeThirdParty") else 0
                desc_of = _clean_str(item.get("descendantOf"), 96)

                row = db.execute(
                    """
                    SELECT first_seen, processes_json, last_rule, claude_protected, claude_third_party, descendant_of
                    FROM domain_daily_stats
                    WHERE day=? AND owner=? AND fid=? AND device_id=? AND track=? AND host=?
                    """,
                    (day, owner, fid, device_id, track, host),
                ).fetchone()
                if row is None:
                    db.execute(
                        """
                        INSERT INTO domain_daily_stats (
                            day, owner, fid, device_id, device_label, track, host,
                            hit_count, upload, download, first_seen, last_seen,
                            processes_json, last_rule, claude_protected, claude_third_party,
                            claude_intercepted, descendant_of
                        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            day, owner, fid, device_id, device_label, track, host,
                            hits, up, down, first_seen, last_seen,
                            _merge_str_lists("[]", procs, 10), last_rule,
                            claude_prot, claude_tp, intercepted, desc_of,
                        ),
                    )
                else:
                    merged_procs = _merge_str_lists(row["processes_json"], procs, 10)
                    new_first = min(row["first_seen"] or first_seen, first_seen)
                    db.execute(
                        """
                        UPDATE domain_daily_stats
                        SET device_label=?,
                            hit_count = hit_count + ?,
                            upload = upload + ?,
                            download = download + ?,
                            first_seen = ?,
                            last_seen = MAX(last_seen, ?),
                            processes_json = ?,
                            last_rule = CASE WHEN ? != '' THEN ? ELSE last_rule END,
                            claude_protected = MAX(claude_protected, ?),
                            claude_third_party = MAX(claude_third_party, ?),
                            claude_intercepted = claude_intercepted + ?,
                            descendant_of = CASE WHEN ? != '' THEN ? ELSE descendant_of END
                        WHERE day=? AND owner=? AND fid=? AND device_id=? AND track=? AND host=?
                        """,
                        (
                            device_label, hits, up, down, new_first, last_seen,
                            merged_procs, last_rule, last_rule,
                            claude_prot, claude_tp, intercepted,
                            desc_of, desc_of,
                            day, owner, fid, device_id, track, host,
                        ),
                    )
                stored["domains"] += 1

                # Record real-time hourly bucket for 24h x 7d tactical heatmap
                ev_hour = _hour_int(last_seen)
                g_h_inc = hits if track in ("guard_ssfp", "guard") else 0
                f_h_inc = hits if track == "fast" else 0
                d_h_inc = hits if track == "direct" else 0
                r_h_inc = hits if track == "reject" else 0
                g_b_inc = (up + down) if track in ("guard_ssfp", "guard") else 0
                f_b_inc = (up + down) if track == "fast" else 0
                d_b_inc = (up + down) if track == "direct" else 0
                db.execute(
                    """
                    INSERT INTO hourly_activity_stats (
                        day, hour, owner, fid, device_id,
                        guard_hits, fast_hits, direct_hits, reject_hits, intercepted_hits,
                        guard_bytes, fast_bytes, direct_bytes
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(day, hour, owner, fid, device_id) DO UPDATE SET
                        guard_hits = guard_hits + excluded.guard_hits,
                        fast_hits = fast_hits + excluded.fast_hits,
                        direct_hits = direct_hits + excluded.direct_hits,
                        reject_hits = reject_hits + excluded.reject_hits,
                        intercepted_hits = intercepted_hits + excluded.intercepted_hits,
                        guard_bytes = guard_bytes + excluded.guard_bytes,
                        fast_bytes = fast_bytes + excluded.fast_bytes,
                        direct_bytes = direct_bytes + excluded.direct_bytes
                    """,
                    (
                        day, ev_hour, owner, fid, device_id,
                        g_h_inc, f_h_inc, d_h_inc, r_h_inc, intercepted,
                        g_b_inc, f_b_inc, d_b_inc,
                    ),
                )

        # 3. Incremental app/process deltas
        app_deltas = payload.get("appDeltas")
        if isinstance(app_deltas, list):
            for item in app_deltas[:MAX_APPS_PER_SYNC]:
                if not isinstance(item, dict):
                    continue
                pkey = _clean_str(item.get("processKey"), 220).lower()
                pname = _clean_str(item.get("processName"), 128)
                ppath = _clean_str(item.get("processPath"), 260)
                if not pkey:
                    pkey = (ppath or pname).lower()
                if not pkey:
                    continue
                g_h = _nonneg_int(item.get("guardDelta"), 10**9)
                f_h = _nonneg_int(item.get("fastDelta"), 10**9)
                d_h = _nonneg_int(item.get("directDelta"), 10**9)
                r_h = _nonneg_int(item.get("rejectDelta"), 10**9)
                c_i = _nonneg_int(item.get("interceptedDelta"), 10**9)
                up = _nonneg_int(item.get("uploadDelta"))
                down = _nonneg_int(item.get("downloadDelta"))
                if g_h + f_h + d_h + r_h + c_i + up + down == 0:
                    continue
                last_seen = _nonneg_int(item.get("lastSeen")) or now_ts
                day = _day_str(last_seen)
                policy = _clean_str(item.get("policy"), 16)
                inc_ch = 1 if item.get("includeChildren") else 0
                net_lk = 1 if item.get("networkLock") else 0
                cl_pr = 1 if item.get("claudeProtected") else 0
                dom_cnt = _nonneg_int(item.get("domainCount"), 10000)
                top_hosts = item.get("topHosts") if isinstance(item.get("topHosts"), list) else []
                descs = item.get("descendants") if isinstance(item.get("descendants"), list) else []

                row = db.execute(
                    """
                    SELECT top_hosts_json, descendants_json, domain_count
                    FROM app_daily_stats
                    WHERE day=? AND owner=? AND fid=? AND device_id=? AND process_key=?
                    """,
                    (day, owner, fid, device_id, pkey),
                ).fetchone()
                if row is None:
                    db.execute(
                        """
                        INSERT INTO app_daily_stats (
                            day, owner, fid, device_id, device_label,
                            process_key, process_name, process_path, policy,
                            include_children, network_lock, claude_protected,
                            guard_hits, fast_hits, direct_hits, reject_hits, claude_intercepted,
                            upload, download, domain_count, top_hosts_json, descendants_json, last_seen
                        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            day, owner, fid, device_id, device_label,
                            pkey, pname, ppath, policy,
                            inc_ch, net_lk, cl_pr,
                            g_h, f_h, d_h, r_h, c_i,
                            up, down, dom_cnt,
                            _merge_str_lists("[]", top_hosts, 16),
                            _merge_str_lists("[]", descs, 12),
                            last_seen,
                        ),
                    )
                else:
                    merged_hosts = _merge_str_lists(row["top_hosts_json"], top_hosts, 16)
                    merged_descs = _merge_str_lists(row["descendants_json"], descs, 12)
                    db.execute(
                        """
                        UPDATE app_daily_stats
                        SET device_label=?,
                            process_name = CASE WHEN ? != '' THEN ? ELSE process_name END,
                            process_path = CASE WHEN ? != '' THEN ? ELSE process_path END,
                            policy = CASE WHEN ? != '' THEN ? ELSE policy END,
                            include_children = ?,
                            network_lock = ?,
                            claude_protected = MAX(claude_protected, ?),
                            guard_hits = guard_hits + ?,
                            fast_hits = fast_hits + ?,
                            direct_hits = direct_hits + ?,
                            reject_hits = reject_hits + ?,
                            claude_intercepted = claude_intercepted + ?,
                            upload = upload + ?,
                            download = download + ?,
                            domain_count = MAX(domain_count, ?),
                            top_hosts_json = ?,
                            descendants_json = ?,
                            last_seen = MAX(last_seen, ?)
                        WHERE day=? AND owner=? AND fid=? AND device_id=? AND process_key=?
                        """,
                        (
                            device_label,
                            pname, pname, ppath, ppath, policy, policy,
                            inc_ch, net_lk, cl_pr,
                            g_h, f_h, d_h, r_h, c_i,
                            up, down, dom_cnt, merged_hosts, merged_descs, last_seen,
                            day, owner, fid, device_id, pkey,
                        ),
                    )
                stored["apps"] += 1

        # 4. Security audit events (deduplicated)
        events = payload.get("events")
        if isinstance(events, list):
            for ev in events[:MAX_EVENTS_PER_SYNC]:
                if not isinstance(ev, dict):
                    continue
                ts = _nonneg_int(ev.get("time")) or now_ts
                day = _day_str(ts)
                kind = _clean_str(ev.get("kind"), 24)
                level = _clean_str(ev.get("level"), 16)
                title = _clean_str(ev.get("title"), 160)
                detail = _clean_str(ev.get("detail"), 512)
                if not title:
                    continue
                cur = db.execute(
                    """
                    INSERT OR IGNORE INTO security_events_log (
                        ts, day, owner, fid, device_id, device_label, kind, level, title, detail
                    ) VALUES (?,?,?,?,?,?,?,?,?,?)
                    """,
                    (ts, day, owner, fid, device_id, device_label, kind, level, title, detail),
                )
                if cur.rowcount > 0:
                    stored["events"] += 1

        # Periodically prune records older than 90 days (cheap on indexed columns)
        if now_ts % 20 == 0 or stored["checkup"] > 0:
            _prune_old(db, now_ts)

    return {"ok": True, "serverTime": now_ts, "stored": stored}


def _scope_clause(
    is_admin: bool,
    username: str,
    allowed_fids: Sequence[str],
    req: Dict[str, Any],
    day_col: str = "day",
    aliases: Sequence[str] = (),
    exclude: Sequence[str] = (),
) -> Tuple[str, List[Any]]:
    """`aliases` 是本人改名前的用户名；`exclude` 是确认归属他人的设备。两者只对普通成员生效。"""
    clauses: List[str] = []
    params: List[Any] = []

    # Date window
    start_day = _clean_str(req.get("startDate"), 16)
    end_day = _clean_str(req.get("endDate"), 16)
    if start_day and end_day:
        if start_day > end_day:
            start_day, end_day = end_day, start_day
        clauses.append(f"{day_col} >= ? AND {day_col} <= ?")
        params.extend([start_day, end_day])
    elif start_day:
        clauses.append(f"{day_col} >= ?")
        params.append(start_day)
    elif end_day:
        clauses.append(f"{day_col} <= ?")
        params.append(end_day)
    else:
        days = _nonneg_int(req.get("days"), 90) or 7
        cutoff = _day_str(int(time.time()) - (days - 1) * 86400)
        clauses.append(f"{day_col} >= ?")
        params.append(cutoff)

    # Multi-tenant isolation
    if is_admin:
        req_owner = _clean_str(req.get("owner"), 64).lower()
        if req_owner:
            clauses.append("owner = ?")
            params.append(req_owner)
        req_fid = _clean_str(req.get("fid"), 32)
        if req_fid:
            clauses.append("fid = ?")
            params.append(req_fid)
    else:
        names = [_clean_str(n, 64).lower() for n in (username, *aliases)]
        clauses.append(f"owner IN ({','.join('?' for _ in names)})")
        params.extend(names)
        if exclude:
            clauses.append(f"device_id NOT IN ({','.join('?' for _ in exclude)})")
            params.extend(exclude)
        fids = [str(f) for f in allowed_fids if str(f).strip()]
        if not fids:
            clauses.append("1 = 0")
        else:
            req_fid = _clean_str(req.get("fid"), 32)
            if req_fid:
                if req_fid not in fids:
                    clauses.append("1 = 0")
                else:
                    clauses.append("fid = ?")
                    params.append(req_fid)
            else:
                placeholders = ",".join("?" for _ in fids)
                clauses.append(f"fid IN ({placeholders})")
                params.extend(fids)

    req_dev = _clean_str(req.get("deviceId"), 96)
    if req_dev:
        clauses.append("device_id = ?")
        params.append(req_dev)

    return " AND ".join(clauses), params


AI_ECOSYSTEM_DEFS: Tuple[Tuple[str, str, Tuple[str, ...]], ...] = (
    ("claude", "Claude / Anthropic", ("anthropic.com", "claude.ai", "claude.com", "claudeusercontent.com")),
    ("openai", "ChatGPT / OpenAI", ("openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com", "sora.com")),
    ("gemini", "Google Gemini / AI", (
        "gemini.google.com",
        "generativelanguage.googleapis.com",
        "aistudio.google.com",
        "cloudcode-pa.googleapis.com",
        "daily-cloudcode-pa.googleapis.com",
        "autopush-cloudcode-pa.googleapis.com",
        "staging-cloudcode-pa.googleapis.com",
        "cloudaicompanion.googleapis.com",
        "aisandbox-pa.googleapis.com",
        "antigravity-pa.googleapis.com",
        "deepmind.com",
    )),
    ("cursor", "Cursor AI", ("cursor.sh", "cursor.com", "cursor-cdn.com")),
    ("copilot", "GitHub Copilot", ("githubcopilot.com", "copilot-proxy.githubusercontent.com")),
    ("other_ai", "其他 AI 平台", ("perplexity.ai", "x.ai", "grok.com", "mistral.ai", "poe.com", "cohere.ai", "huggingface.co", "midjourney.com")),
)

VALID_VERDICTS = {"ai_guard", "risk_guard", "fast_ok", "ignored", "auto"}


def set_domain_verdict(
    is_admin: bool,
    username: str,
    req: Dict[str, Any],
    db_path: str = DEFAULT_DB_PATH,
) -> Dict[str, Any]:
    """Persist or remove a human-in-the-loop domain classification verdict.
    Admins default to global scope ('*') unless scopeOwner is explicitly set; regular users
    are strictly isolated to their own username scope.
    """
    init_db(db_path)
    host = _clean_str(req.get("host"), 190).lower().lstrip(".").rstrip(".")
    verdict = _clean_str(req.get("verdict"), 24).lower()
    note = _clean_str(req.get("note"), 200)
    if not host or "." not in host or " " in host or verdict not in VALID_VERDICTS:
        return {"ok": False, "error": "域名或裁决类型无效"}
    uname = _clean_str(username, 64).lower()
    if not uname:
        return {"ok": False, "error": "未登录"}
    if is_admin:
        scope_owner = _clean_str(req.get("scopeOwner"), 64).lower() or "*"
    else:
        scope_owner = uname
    now_ts = int(time.time())
    with closing(_connect(db_path)) as db, db:
        if verdict == "auto":
            db.execute(
                "DELETE FROM domain_verdicts WHERE scope_owner = ? AND host = ?",
                (scope_owner, host),
            )
            if is_admin and scope_owner == "*":
                db.execute(
                    "DELETE FROM domain_verdicts WHERE scope_owner = ? AND host = ?",
                    (uname, host),
                )
        else:
            db.execute(
                """
                INSERT INTO domain_verdicts (scope_owner, host, verdict, note, updated_by, updated_at)
                VALUES (?,?,?,?,?,?)
                ON CONFLICT(scope_owner, host) DO UPDATE SET
                    verdict = excluded.verdict,
                    note = excluded.note,
                    updated_by = excluded.updated_by,
                    updated_at = excluded.updated_at
                """,
                (scope_owner, host, verdict, note, uname, now_ts),
            )
    return {"ok": True, "host": host, "verdict": verdict, "scopeOwner": scope_owner, "updatedAt": now_ts}


def _load_verdicts(
    db: sqlite3.Connection,
    is_admin: bool,
    username: str,
) -> Tuple[Dict[str, Dict[str, Any]], List[Dict[str, Any]]]:
    uname = _clean_str(username, 64).lower()
    if is_admin:
        rows = db.execute(
            "SELECT scope_owner, host, verdict, note, updated_by, updated_at FROM domain_verdicts ORDER BY CASE WHEN scope_owner='*' THEN 0 ELSE 1 END, updated_at DESC"
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT scope_owner, host, verdict, note, updated_by, updated_at FROM domain_verdicts WHERE scope_owner IN ('*', ?) ORDER BY CASE WHEN scope_owner='*' THEN 0 ELSE 1 END, updated_at DESC",
            (uname,),
        ).fetchall()
    vmap: Dict[str, Dict[str, Any]] = {}
    items: List[Dict[str, Any]] = []
    for r in rows:
        obj = {
            "scopeOwner": r["scope_owner"],
            "host": r["host"],
            "verdict": r["verdict"],
            "note": r["note"],
            "updatedBy": r["updated_by"],
            "updatedAt": int(r["updated_at"] or 0),
        }
        vmap[r["host"]] = obj
        items.append(obj)
    return vmap, items


def _resolve_verdict(vmap: Dict[str, Dict[str, Any]], host: str) -> Optional[Dict[str, Any]]:
    hl = (host or "").strip().lower()
    if not hl or not vmap:
        return None
    if hl in vmap:
        return vmap[hl]
    parts = hl.split(".")
    for i in range(1, len(parts) - 1):
        suf = ".".join(parts[i:])
        if suf in vmap:
            return vmap[suf]
    return None

RISK_TELEMETRY_SUFFIXES: Tuple[str, ...] = (
    "posthog.com", "datadoghq.com", "sentry.io", "statsig.com", "statsigapi.net",
    "segment.io", "segment.com", "mixpanel.com", "amplitude.com", "launchdarkly.com",
    "intercom.io", "intercomcdn.com", "cloudflareinsights.com", "arkoselabs.com",
    "funcaptcha.com", "hcaptcha.com", "stripe.com", "stripe.network", "auth0.com",
    "okta.com", "workos.com", "clerk.com", "clerk.accounts.dev",
)

DEV_INFRA_SUFFIXES: Tuple[str, ...] = (
    "npmjs.org", "npmjs.com", "yarnpkg.com", "pnpm.io", "jsr.io",
    "github.com", "githubusercontent.com", "githubassets.com", "gitlab.com", "bitbucket.org",
    "docker.io", "docker.com", "ghcr.io", "gcr.io", "quay.io", "registry.k8s.io",
    "pypi.org", "pythonhosted.org", "proxy.golang.org", "sum.golang.org", "pkg.go.dev",
    "crates.io", "rubygems.org", "maven.org", "gradle.org", "nuget.org", "brew.sh",
    "debian.org", "ubuntu.com", "alpinelinux.org", "fedoraproject.org", "archlinux.org",
    "apple.com", "icloud.com", "microsoft.com", "windowsupdate.com",
)


def _host_matches_suffixes(host: str, suffixes: Sequence[str]) -> bool:
    hl = (host or "").strip().lower()
    if not hl:
        return False
    for suf in suffixes:
        if hl == suf or hl.endswith("." + suf):
            return True
    return False


def _classify_deviation_host(host: str, cl_prot: int = 0) -> str:
    if _host_matches_suffixes(host, RISK_TELEMETRY_SUFFIXES):
        return "risk_telemetry"
    if _match_ai_bucket(host, 0) is not None:
        return "ai_core"
    if _host_matches_suffixes(host, DEV_INFRA_SUFFIXES):
        return "dev_infra"
    return "other"


def _match_ai_bucket(host: str, cl_prot: int = 0) -> Optional[str]:
    hl = (host or "").strip().lower()
    if cl_prot:
        return "claude"
    if not hl:
        return None
    if hl.endswith("-cloudcode-pa.googleapis.com"):
        return "gemini"
    for aid, _, suffixes in AI_ECOSYSTEM_DEFS:
        for suf in suffixes:
            if hl == suf or hl.endswith("." + suf):
                return aid
    return None


def _ai_group_sql_clause(ai_group: str) -> Tuple[str, List[Any]]:
    if ai_group == "claude":
        parts = ["claude_protected = 1"]
        params: List[Any] = []
        for suf in AI_ECOSYSTEM_DEFS[0][2]:
            parts.append("LOWER(host) = ? OR LOWER(host) LIKE ?")
            params.extend([suf, "%." + suf])
        return "(" + " OR ".join(parts) + ")", params
    for aid, _, suffixes in AI_ECOSYSTEM_DEFS:
        if aid == ai_group:
            parts = []
            params = []
            for suf in suffixes:
                parts.append("LOWER(host) = ? OR LOWER(host) LIKE ?")
                params.extend([suf, "%." + suf])
            return "(" + " OR ".join(parts) + ")", params
    return "", []


def query_security_analytics(
    is_admin: bool,
    username: str,
    allowed_fids: Sequence[str],
    req: Dict[str, Any],
    db_path: str = DEFAULT_DB_PATH,
    aliases: Sequence[str] = (),
    exclude: Sequence[str] = (),
) -> Dict[str, Any]:
    """Return multi-tenant security & routing analytics grouped by user, subscription, and device."""
    init_db(db_path)
    where_sql, params = _scope_clause(is_admin, username, allowed_fids, req, "day", aliases, exclude)
    # Unfiltered tenant+date scope for dropdown options so selecting one user/device never locks out switching.
    base_req = {k: v for k, v in req.items() if k not in ("owner", "fid", "deviceId")}
    opt_where_sql, opt_params = _scope_clause(is_admin, username, allowed_fids, base_req, "day", aliases, exclude)
    track_filter = _clean_str(req.get("track"), 24).lower()
    claude_only = bool(req.get("claudeOnly"))
    third_party_only = bool(req.get("thirdPartyOnly"))
    intercepted_only = bool(req.get("interceptedOnly"))
    ai_group = _clean_str(req.get("aiGroup"), 24).lower()

    with closing(_connect(db_path)) as db:
        # 0. Tenant-scoped dropdown filter options (independent of currently selected owner/fid/device)
        opt_dev_rows = db.execute(
            f"""
            SELECT owner, fid, device_id, MAX(device_label) AS device_label
            FROM (
                SELECT owner, fid, device_id, device_label FROM domain_daily_stats WHERE {opt_where_sql}
                UNION ALL
                SELECT owner, fid, device_id, device_label FROM checkup_snapshots WHERE {opt_where_sql}
            )
            GROUP BY owner, fid, device_id
            ORDER BY owner ASC, device_label ASC
            """,
            list(opt_params) + list(opt_params),
        ).fetchall()
        opt_owners: Dict[str, Dict[str, Any]] = {}
        opt_subs: Dict[Tuple[str, str], Dict[str, Any]] = {}
        opt_devices: List[Dict[str, str]] = []
        for r in opt_dev_rows:
            ow, fid_v, did = r["owner"], r["fid"], r["device_id"]
            dl = r["device_label"] or did[:8]
            opt_devices.append({"owner": ow, "fid": fid_v, "deviceId": did, "deviceLabel": dl})
            entry = opt_owners.setdefault(ow, {"owner": ow, "deviceCount": 0})
            entry["deviceCount"] += 1
            sub_e = opt_subs.setdefault((ow, fid_v), {"owner": ow, "fid": fid_v, "deviceCount": 0})
            sub_e["deviceCount"] += 1
        filter_options = {
            "owners": sorted(opt_owners.values(), key=lambda x: x["owner"]),
            "subscriptions": sorted(opt_subs.values(), key=lambda x: (x["owner"], x["fid"])),
            "devices": opt_devices,
        }

        # 0b. Load human-in-the-loop manual verdicts
        verdict_map, domain_verdicts = _load_verdicts(db, is_admin, username)

        # 1. Domain summary & top domains
        dom_where = where_sql
        dom_params = list(params)
        if track_filter in ("guard_ssfp", "guard", "fast", "direct", "reject"):
            dom_where += " AND track = ?"
            dom_params.append(track_filter)
        elif track_filter == "guard_all":
            dom_where += " AND track IN ('guard_ssfp', 'guard')"
        if claude_only:
            dom_where += " AND claude_protected = 1"
        if third_party_only:
            dom_where += " AND claude_third_party = 1"
        if intercepted_only:
            dom_where += " AND claude_intercepted > 0"
        if ai_group:
            ai_clause, ai_c_params = _ai_group_sql_clause(ai_group)
            if ai_clause:
                dom_where += " AND " + ai_clause
                dom_params.extend(ai_c_params)

        guard_uniq_row = db.execute(
            f"""
            SELECT COUNT(DISTINCT CASE WHEN track IN ('guard_ssfp','guard') THEN host END) AS guard_hosts,
                   COUNT(DISTINCT host) AS all_hosts
            FROM domain_daily_stats
            WHERE {where_sql}
            """,
            params,
        ).fetchone()
        guard_unique_hosts = int((guard_uniq_row["guard_hosts"] if guard_uniq_row else 0) or 0)
        all_unique_hosts = int((guard_uniq_row["all_hosts"] if guard_uniq_row else 0) or 0)

        track_rows = db.execute(
            f"""
            SELECT track,
                   SUM(hit_count) AS hits,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   COUNT(DISTINCT host) AS unique_hosts,
                   SUM(CASE WHEN claude_protected=1 THEN hit_count ELSE 0 END) AS claude_hits,
                   SUM(CASE WHEN claude_third_party=1 THEN hit_count ELSE 0 END) AS claude_tp_hits,
                   SUM(claude_intercepted) AS claude_intercepted
            FROM domain_daily_stats
            WHERE {where_sql}
            GROUP BY track
            """,
            params,
        ).fetchall()

        track_summary: Dict[str, Dict[str, int]] = {}
        total_hits = 0
        total_up = 0
        total_down = 0
        claude_hits = 0
        claude_tp_hits = 0
        claude_intercepted = 0
        for r in track_rows:
            tk = r["track"]
            h = int(r["hits"] or 0)
            u = int(r["up"] or 0)
            d = int(r["down"] or 0)
            track_summary[tk] = {
                "hits": h,
                "upload": u,
                "download": d,
                "uniqueHosts": int(r["unique_hosts"] or 0),
            }
            total_hits += h
            total_up += u
            total_down += d
            claude_hits += int(r["claude_hits"] or 0)
            claude_tp_hits += int(r["claude_tp_hits"] or 0)
            claude_intercepted += int(r["claude_intercepted"] or 0)

        order_sql = "(SUM(upload) + SUM(download)) DESC, hits DESC" if _clean_str(req.get("sortBy"), 16) == "bytes" else "hits DESC, last_seen DESC"
        top_domains_rows = db.execute(
            f"""
            SELECT host, track,
                   SUM(hit_count) AS hits,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   MIN(first_seen) AS first_seen,
                   MAX(last_seen) AS last_seen,
                   MAX(claude_protected) AS claude_protected,
                   MAX(claude_third_party) AS claude_third_party,
                   SUM(claude_intercepted) AS claude_intercepted,
                   MAX(last_rule) AS last_rule,
                   MAX(descendant_of) AS descendant_of,
                   GROUP_CONCAT(processes_json, char(10)) AS procs_blob,
                   COUNT(DISTINCT device_id) AS device_count
            FROM domain_daily_stats
            WHERE {dom_where}
            GROUP BY host, track
            ORDER BY {order_sql}
            LIMIT 120
            """,
            dom_params,
        ).fetchall()

        def _unpack_procs(blob: Any, limit: int = 8) -> List[str]:
            out: List[str] = []
            seen: set = set()
            for part in str(blob or "").split("\n"):
                part = part.strip()
                if not part:
                    continue
                try:
                    arr = json.loads(part)
                except Exception:
                    continue
                if isinstance(arr, list):
                    for item in arr:
                        s = str(item or "").strip()
                        if s and s not in seen:
                            seen.add(s)
                            out.append(s)
                            if len(out) >= limit:
                                return out
            return out

        top_domains = [
            {
                "host": r["host"],
                "track": r["track"],
                "hitCount": int(r["hits"] or 0),
                "upload": int(r["up"] or 0),
                "download": int(r["down"] or 0),
                "firstSeen": int(r["first_seen"] or 0),
                "lastSeen": int(r["last_seen"] or 0),
                "claudeProtected": bool(r["claude_protected"]),
                "claudeThirdParty": bool(r["claude_third_party"]),
                "claudeIntercepted": int(r["claude_intercepted"] or 0),
                "lastRule": r["last_rule"] or "",
                "descendantOf": r["descendant_of"] or "",
                "processes": _unpack_procs(r["procs_blob"]),
                "deviceCount": int(r["device_count"] or 0),
            }
            for r in top_domains_rows
        ]

        # 1b. Heavy bandwidth domains queried per track (Guard vs Fast) so direct traffic never starves them.
        def _query_heavy(track_sql: str, limit: int = 12) -> List[Dict[str, Any]]:
            rows = db.execute(
                f"""
                SELECT host, MAX(track) AS track,
                       SUM(hit_count) AS hits,
                       SUM(upload) AS up,
                       SUM(download) AS down,
                       MAX(claude_protected) AS claude_protected,
                       MAX(claude_third_party) AS claude_third_party,
                       SUM(claude_intercepted) AS claude_intercepted,
                       MAX(last_rule) AS last_rule,
                       GROUP_CONCAT(processes_json, char(10)) AS procs_blob
                FROM domain_daily_stats
                WHERE {where_sql} AND {track_sql}
                GROUP BY host
                ORDER BY (SUM(upload) + SUM(download)) DESC
                LIMIT ?
                """,
                list(params) + [limit],
            ).fetchall()
            out_heavy: List[Dict[str, Any]] = []
            for r in rows:
                h_str = r["host"]
                cl_p = bool(r["claude_protected"])
                auto_ai = _match_ai_bucket(h_str, 1 if cl_p else 0)
                auto_cat = "ai" if auto_ai else _classify_deviation_host(h_str, 1 if cl_p else 0)
                mv = _resolve_verdict(verdict_map, h_str)
                out_heavy.append(
                    {
                        "host": h_str,
                        "track": r["track"],
                        "hitCount": int(r["hits"] or 0),
                        "upload": int(r["up"] or 0),
                        "download": int(r["down"] or 0),
                        "bytes": int(r["up"] or 0) + int(r["down"] or 0),
                        "claudeProtected": cl_p,
                        "claudeThirdParty": bool(r["claude_third_party"]),
                        "claudeIntercepted": int(r["claude_intercepted"] or 0),
                        "lastRule": r["last_rule"] or "",
                        "processes": _unpack_procs(r["procs_blob"], 6),
                        "autoCategory": auto_cat,
                        "manualVerdict": mv["verdict"] if mv else "",
                        "verdictBy": mv["updatedBy"] if mv else "",
                    }
                )
            return out_heavy

        heavy_guard_domains = _query_heavy("track IN ('guard_ssfp', 'guard')", 12)
        heavy_fast_domains = _query_heavy("track = 'fast'", 12)
        top_heavy_domains = sorted(
            heavy_guard_domains + heavy_fast_domains,
            key=lambda x: x["bytes"],
            reverse=True,
        )[:24]

        # 1c. AI Ecosystem Guard Coverage (exact suffix matching, zero substring false positives)
        ai_rows = db.execute(
            f"""
            SELECT host, track,
                   SUM(hit_count) AS hits,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   MAX(claude_protected) AS claude_protected,
                   MAX(claude_third_party) AS claude_third_party,
                   SUM(claude_intercepted) AS claude_intercepted
            FROM domain_daily_stats
            WHERE {where_sql}
            GROUP BY host, track
            """,
            params,
        ).fetchall()

        ai_buckets: Dict[str, Dict[str, Any]] = {
            aid: {
                "id": aid,
                "name": aname,
                "hits": 0,
                "guardHits": 0,
                "fastHits": 0,
                "directHits": 0,
                "intercepted": 0,
                "upload": 0,
                "download": 0,
                "hosts": set(),
                "thirdPartyHosts": set(),
            }
            for aid, aname, _ in AI_ECOSYSTEM_DEFS
        }

        for r in ai_rows:
            bid = _match_ai_bucket(r["host"] or "", int(r["claude_protected"] or 0))
            if not bid:
                continue
            b = ai_buckets[bid]
            h = int(r["hits"] or 0)
            tk = r["track"] or ""
            b["hits"] += h
            if tk in ("guard_ssfp", "guard"):
                b["guardHits"] += h
            elif tk == "fast":
                b["fastHits"] += h
            elif tk == "direct":
                b["directHits"] += h
            b["intercepted"] += int(r["claude_intercepted"] or 0)
            b["upload"] += int(r["up"] or 0)
            b["download"] += int(r["down"] or 0)
            b["hosts"].add(r["host"])
            if int(r["claude_third_party"] or 0):
                b["thirdPartyHosts"].add(r["host"])

        ai_ecosystem = []
        for aid, _, _ in AI_ECOSYSTEM_DEFS:
            b = ai_buckets[aid]
            tot = b["hits"]
            cov = round((b["guardHits"] / tot) * 100, 1) if tot > 0 else None
            ai_ecosystem.append(
                {
                    "id": b["id"],
                    "name": b["name"],
                    "hits": tot,
                    "guardHits": b["guardHits"],
                    "fastHits": b["fastHits"],
                    "directHits": b["directHits"],
                    "intercepted": b["intercepted"],
                    "upload": b["upload"],
                    "download": b["download"],
                    "bytes": b["upload"] + b["download"],
                    "hostCount": len(b["hosts"]),
                    "thirdPartyCount": len(b["thirdPartyHosts"]),
                    "guardCoveragePct": cov,
                }
            )

        # 2. Top apps
        top_apps_rows = db.execute(
            f"""
            SELECT process_key,
                   MAX(process_name) AS process_name,
                   MAX(process_path) AS process_path,
                   MAX(policy) AS policy,
                   MAX(claude_protected) AS claude_protected,
                   SUM(guard_hits) AS guard_hits,
                   SUM(fast_hits) AS fast_hits,
                   SUM(direct_hits) AS direct_hits,
                   SUM(reject_hits) AS reject_hits,
                   SUM(claude_intercepted) AS claude_intercepted,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   MAX(domain_count) AS domain_count,
                   MAX(last_seen) AS last_seen,
                   COUNT(DISTINCT device_id) AS device_count
            FROM app_daily_stats
            WHERE {where_sql}
            GROUP BY process_key
            ORDER BY claude_protected DESC, (SUM(guard_hits)+SUM(fast_hits)+SUM(direct_hits)) DESC
            LIMIT 60
            """,
            params,
        ).fetchall()
        top_apps = [
            {
                "processKey": r["process_key"],
                "processName": r["process_name"] or r["process_key"],
                "processPath": r["process_path"] or "",
                "policy": r["policy"] or "",
                "claudeProtected": bool(r["claude_protected"]),
                "guardHits": int(r["guard_hits"] or 0),
                "fastHits": int(r["fast_hits"] or 0),
                "directHits": int(r["direct_hits"] or 0),
                "rejectHits": int(r["reject_hits"] or 0),
                "claudeIntercepted": int(r["claude_intercepted"] or 0),
                "upload": int(r["up"] or 0),
                "download": int(r["down"] or 0),
                "domainCount": int(r["domain_count"] or 0),
                "lastSeen": int(r["last_seen"] or 0),
                "deviceCount": int(r["device_count"] or 0),
            }
            for r in top_apps_rows
        ]

        # 3. Breakdown by user / subscription / device
        by_device_rows = db.execute(
            f"""
            SELECT owner, fid, device_id,
                   MAX(device_label) AS device_label,
                   SUM(hit_count) AS total_hits,
                   SUM(CASE WHEN track IN ('guard_ssfp','guard') THEN hit_count ELSE 0 END) AS guard_hits,
                   SUM(CASE WHEN track='fast' THEN hit_count ELSE 0 END) AS fast_hits,
                   SUM(CASE WHEN track='direct' THEN hit_count ELSE 0 END) AS direct_hits,
                   SUM(CASE WHEN track='reject' THEN hit_count ELSE 0 END) AS reject_hits,
                   SUM(CASE WHEN track IN ('guard_ssfp','guard') THEN upload + download ELSE 0 END) AS guard_bytes,
                   SUM(CASE WHEN track='fast' THEN upload + download ELSE 0 END) AS fast_bytes,
                   SUM(CASE WHEN track='direct' THEN upload + download ELSE 0 END) AS direct_bytes,
                   SUM(CASE WHEN claude_protected=1 THEN hit_count ELSE 0 END) AS claude_hits,
                   SUM(claude_intercepted) AS claude_intercepted,
                   COUNT(DISTINCT host) AS unique_hosts,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   MAX(last_seen) AS last_seen
            FROM domain_daily_stats
            WHERE {where_sql}
            GROUP BY owner, fid, device_id
            ORDER BY total_hits DESC
            """,
            params,
        ).fetchall()

        # Attach latest checkup snapshot per device
        latest_checkups: Dict[str, Dict[str, Any]] = {}
        chk_rows = db.execute(
            f"""
            SELECT id, ts, day, owner, fid, device_id, device_label, os, agent_version,
                   split_mode, ssfp_enabled, exit_ip, expected_exit, exit_match,
                   ippure_ok, fraud_score, grade, is_residential, is_broadcast,
                   asn, org, country_code, city, ippure_ms,
                   dnsbl_listed, dnsbl_total,
                   leaks_ok, leaks_total, ipv6_blocked, kill_switch_ok, domestic_direct_ok,
                   services_ok, services_total, ai_ok, ai_total, report_json
            FROM checkup_snapshots
            WHERE {where_sql}
            ORDER BY ts DESC
            LIMIT 100
            """,
            params,
        ).fetchall()
        checkup_history: List[Dict[str, Any]] = []
        for r in chk_rows:
            item = {
                "id": r["id"],
                "ts": int(r["ts"]),
                "day": r["day"],
                "owner": r["owner"],
                "fid": r["fid"],
                "deviceId": r["device_id"],
                "deviceLabel": r["device_label"],
                "os": r["os"],
                "agentVersion": r["agent_version"],
                "splitMode": r["split_mode"],
                "ssfpEnabled": bool(r["ssfp_enabled"]),
                "exitIP": r["exit_ip"],
                "expectedExit": r["expected_exit"],
                "exitMatch": bool(r["exit_match"]),
                "ippureOK": bool(r["ippure_ok"]),
                "fraudScore": int(r["fraud_score"]),
                "grade": r["grade"],
                "isResidential": bool(r["is_residential"]),
                "isBroadcast": bool(r["is_broadcast"]),
                "asn": int(r["asn"]),
                "org": r["org"],
                "countryCode": r["country_code"],
                "city": r["city"],
                "ippureMs": int(r["ippure_ms"]),
                "dnsblListed": int(r["dnsbl_listed"]),
                "dnsblTotal": int(r["dnsbl_total"]),
                "leaksOK": int(r["leaks_ok"]),
                "leaksTotal": int(r["leaks_total"]),
                "ipv6Blocked": bool(r["ipv6_blocked"]),
                "killSwitchOK": bool(r["kill_switch_ok"]),
                "domesticDirectOK": bool(r["domestic_direct_ok"]),
                "servicesOK": int(r["services_ok"]),
                "servicesTotal": int(r["services_total"]),
                "aiOK": int(r["ai_ok"]),
                "aiTotal": int(r["ai_total"]),
            }
            if len(checkup_history) < 50:
                try:
                    item["report"] = json.loads(r["report_json"] or "{}")
                except Exception:
                    item["report"] = {}
                checkup_history.append(item)
            if r["device_id"] not in latest_checkups:
                latest_checkups[r["device_id"]] = {k: v for k, v in item.items() if k != "report"}

        by_device: List[Dict[str, Any]] = []
        by_sub_map: Dict[Tuple[str, str], Dict[str, Any]] = {}
        by_user_map: Dict[str, Dict[str, Any]] = {}
        seen_devs = set()

        for r in by_device_rows:
            did = r["device_id"]
            seen_devs.add(did)
            dev_obj = {
                "owner": r["owner"],
                "fid": r["fid"],
                "deviceId": did,
                "deviceLabel": r["device_label"] or did[:8],
                "totalHits": int(r["total_hits"] or 0),
                "guardHits": int(r["guard_hits"] or 0),
                "fastHits": int(r["fast_hits"] or 0),
                "directHits": int(r["direct_hits"] or 0),
                "rejectHits": int(r["reject_hits"] or 0),
                "guardBytes": int(r["guard_bytes"] or 0),
                "fastBytes": int(r["fast_bytes"] or 0),
                "directBytes": int(r["direct_bytes"] or 0),
                "claudeHits": int(r["claude_hits"] or 0),
                "claudeIntercepted": int(r["claude_intercepted"] or 0),
                "uniqueHosts": int(r["unique_hosts"] or 0),
                "upload": int(r["up"] or 0),
                "download": int(r["down"] or 0),
                "lastSeen": int(r["last_seen"] or 0),
                "latestCheckup": latest_checkups.get(did),
            }
            by_device.append(dev_obj)

            sk = (r["owner"], r["fid"])
            so = by_sub_map.setdefault(
                sk,
                {
                    "owner": r["owner"],
                    "fid": r["fid"],
                    "deviceCount": 0,
                    "totalHits": 0,
                    "guardHits": 0,
                    "fastHits": 0,
                    "claudeHits": 0,
                    "claudeIntercepted": 0,
                    "upload": 0,
                    "download": 0,
                },
            )
            so["deviceCount"] += 1
            so["totalHits"] += dev_obj["totalHits"]
            so["guardHits"] += dev_obj["guardHits"]
            so["fastHits"] += dev_obj["fastHits"]
            so["claudeHits"] += dev_obj["claudeHits"]
            so["claudeIntercepted"] += dev_obj["claudeIntercepted"]
            so["upload"] += dev_obj["upload"]
            so["download"] += dev_obj["download"]

            uo = by_user_map.setdefault(
                r["owner"],
                {
                    "owner": r["owner"],
                    "subCount": 0,
                    "deviceCount": 0,
                    "totalHits": 0,
                    "guardHits": 0,
                    "fastHits": 0,
                    "guardBytes": 0,
                    "fastBytes": 0,
                    "directBytes": 0,
                    "claudeHits": 0,
                    "claudeIntercepted": 0,
                    "upload": 0,
                    "download": 0,
                    "latestFraudScore": None,
                    "latestGrade": "",
                    "unhealthyDevices": 0,
                    "_fids": set(),
                    "_latestChkTs": 0,
                },
            )
            uo["_fids"].add(r["fid"])
            uo["subCount"] = len(uo["_fids"])
            uo["deviceCount"] += 1
            uo["totalHits"] += dev_obj["totalHits"]
            uo["guardHits"] += dev_obj["guardHits"]
            uo["fastHits"] += dev_obj["fastHits"]
            uo["guardBytes"] += dev_obj["guardBytes"]
            uo["fastBytes"] += dev_obj["fastBytes"]
            uo["directBytes"] += dev_obj["directBytes"]
            uo["claudeHits"] += dev_obj["claudeHits"]
            uo["claudeIntercepted"] += dev_obj["claudeIntercepted"]
            uo["upload"] += dev_obj["upload"]
            uo["download"] += dev_obj["download"]
            d_chk = dev_obj.get("latestCheckup")
            if isinstance(d_chk, dict):
                if d_chk.get("ippureOK") and d_chk.get("fraudScore", -1) >= 0 and d_chk.get("ts", 0) >= uo["_latestChkTs"]:
                    uo["_latestChkTs"] = d_chk["ts"]
                    uo["latestFraudScore"] = d_chk["fraudScore"]
                    uo["latestGrade"] = d_chk.get("grade") or ""
                if d_chk.get("dnsblListed", 0) > 0 or (d_chk.get("leaksTotal", 0) > 0 and d_chk.get("leaksOK", 0) < d_chk.get("leaksTotal", 0)):
                    uo["unhealthyDevices"] += 1

        # Include devices that only reported checkups (no domain deltas yet)
        for did, chk in latest_checkups.items():
            if did in seen_devs:
                continue
            by_device.append(
                {
                    "owner": chk["owner"],
                    "fid": chk["fid"],
                    "deviceId": did,
                    "deviceLabel": chk["deviceLabel"] or did[:8],
                    "totalHits": 0,
                    "guardHits": 0,
                    "fastHits": 0,
                    "directHits": 0,
                    "rejectHits": 0,
                    "claudeHits": 0,
                    "claudeIntercepted": 0,
                    "uniqueHosts": 0,
                    "upload": 0,
                    "download": 0,
                    "lastSeen": chk["ts"],
                    "latestCheckup": chk,
                }
            )

        by_user = []
        for uo in by_user_map.values():
            uo.pop("_fids", None)
            uo.pop("_latestChkTs", None)
            overseas_b = uo["guardBytes"] + uo["fastBytes"]
            uo["offloadPct"] = round((uo["fastBytes"] / overseas_b) * 100, 1) if overseas_b > 0 else 0.0
            uo["guardSharePct"] = round((uo["guardBytes"] / overseas_b) * 100, 1) if overseas_b > 0 else 0.0
            by_user.append(uo)
        by_user.sort(key=lambda x: (x["guardBytes"], x["totalHits"]), reverse=True)
        by_sub = sorted(by_sub_map.values(), key=lambda x: x["totalHits"], reverse=True)

        # 4. Recent security events
        ev_rows = db.execute(
            f"""
            SELECT ts, day, owner, fid, device_id, device_label, kind, level, title, detail
            FROM security_events_log
            WHERE {where_sql}
            ORDER BY ts DESC
            LIMIT 100
            """,
            params,
        ).fetchall()
        recent_events = [
            {
                "time": int(r["ts"]),
                "day": r["day"],
                "owner": r["owner"],
                "fid": r["fid"],
                "deviceId": r["device_id"],
                "deviceLabel": r["device_label"],
                "kind": r["kind"],
                "level": r["level"],
                "title": r["title"],
                "detail": r["detail"],
            }
            for r in ev_rows
        ]

        # 5. Daily trend for charts (both hits and bytes by track)
        trend_rows = db.execute(
            f"""
            SELECT day,
                   SUM(CASE WHEN track IN ('guard_ssfp','guard') THEN hit_count ELSE 0 END) AS guard_hits,
                   SUM(CASE WHEN track='fast' THEN hit_count ELSE 0 END) AS fast_hits,
                   SUM(CASE WHEN track='direct' THEN hit_count ELSE 0 END) AS direct_hits,
                   SUM(CASE WHEN track='reject' THEN hit_count ELSE 0 END) AS reject_hits,
                   SUM(CASE WHEN track IN ('guard_ssfp','guard') THEN upload + download ELSE 0 END) AS guard_bytes,
                   SUM(CASE WHEN track='fast' THEN upload + download ELSE 0 END) AS fast_bytes,
                   SUM(CASE WHEN track='direct' THEN upload + download ELSE 0 END) AS direct_bytes,
                   SUM(CASE WHEN track='reject' THEN upload + download ELSE 0 END) AS reject_bytes,
                   SUM(CASE WHEN claude_protected=1 THEN hit_count ELSE 0 END) AS claude_hits,
                   SUM(claude_intercepted) AS claude_intercepted,
                   SUM(upload) AS up,
                   SUM(download) AS down
            FROM domain_daily_stats
            WHERE {where_sql}
            GROUP BY day
            ORDER BY day ASC
            """,
            params,
        ).fetchall()
        daily_trend = [
            {
                "day": r["day"],
                "guardHits": int(r["guard_hits"] or 0),
                "fastHits": int(r["fast_hits"] or 0),
                "directHits": int(r["direct_hits"] or 0),
                "rejectHits": int(r["reject_hits"] or 0),
                "guardBytes": int(r["guard_bytes"] or 0),
                "fastBytes": int(r["fast_bytes"] or 0),
                "directBytes": int(r["direct_bytes"] or 0),
                "rejectBytes": int(r["reject_bytes"] or 0),
                "claudeHits": int(r["claude_hits"] or 0),
                "claudeIntercepted": int(r["claude_intercepted"] or 0),
                "upload": int(r["up"] or 0),
                "download": int(r["down"] or 0),
            }
            for r in trend_rows
        ]

        # 6. Deviation drill-down details (accurate attribution + auto-heal detection)
        auto_healed_hosts: set = set()
        for ev in recent_events:
            title_s = ev.get("title") or ""
            detail_s = ev.get("detail") or ""
            if "自动回拉" in title_s or "锁入固定家宽" in title_s:
                auto_healed_hosts.add(detail_s.lower())

        dev_rows = db.execute(
            f"""
            SELECT owner, fid, device_id,
                   MAX(device_label) AS device_label,
                   host, track,
                   MAX(descendant_of) AS descendant_of,
                   SUM(claude_intercepted) AS intercepted,
                   SUM(hit_count) AS hits,
                   SUM(upload + download) AS total_bytes,
                   MAX(last_seen) AS last_seen,
                   MAX(last_rule) AS last_rule,
                   MAX(claude_protected) AS claude_protected,
                   MAX(claude_third_party) AS claude_third_party,
                   GROUP_CONCAT(processes_json, '|||') AS procs_blob
            FROM domain_daily_stats
            WHERE {where_sql} AND claude_intercepted > 0
            GROUP BY owner, fid, device_id, host, track
            ORDER BY intercepted DESC, last_seen DESC
            LIMIT 60
            """,
            params,
        ).fetchall()
        deviation_details: List[Dict[str, Any]] = []
        dev_high_risk = 0
        dev_infra_noise = 0
        dev_auto_healed = 0
        dev_manual_resolved = 0
        dev_unique_hosts: set = set()
        for r in dev_rows:
            procs_seen: List[str] = []
            seen_p = set()
            for chunk in (r["procs_blob"] or "").split("|||"):
                if not chunk:
                    continue
                try:
                    arr = json.loads(chunk)
                    if isinstance(arr, list):
                        for p in arr:
                            ps = str(p).strip()
                            if ps and ps.lower() not in seen_p:
                                seen_p.add(ps.lower())
                                procs_seen.append(ps)
                except Exception:
                    pass
            host_s = r["host"]
            desc_of = (r["descendant_of"] or "").strip()
            cl_prot = int(r["claude_protected"] or 0)
            icount = int(r["intercepted"] or 0)
            category = _classify_deviation_host(host_s, cl_prot)
            # Determine accurate attribution: direct Claude vs named parent descendant
            is_claude_direct = any("claude" in p.lower() or "anthropic" in p.lower() for p in procs_seen) and not desc_of
            source_kind = "claude_direct" if is_claude_direct else ("descendant" if desc_of else "guard_app")
            healed = any(host_s.lower() in blob for blob in auto_healed_hosts)
            mv = _resolve_verdict(verdict_map, host_s)
            mv_code = mv["verdict"] if mv else ""
            dev_unique_hosts.add(host_s)
            if mv_code in ("fast_ok", "ignored"):
                dev_manual_resolved += icount
            elif category == "dev_infra" and source_kind == "descendant" and mv_code not in ("ai_guard", "risk_guard"):
                dev_infra_noise += icount
            else:
                dev_high_risk += icount
            if healed:
                dev_auto_healed += 1
            deviation_details.append(
                {
                    "owner": r["owner"],
                    "fid": r["fid"],
                    "deviceId": r["device_id"],
                    "deviceLabel": r["device_label"] or r["device_id"][:8],
                    "host": host_s,
                    "track": r["track"],
                    "descendantOf": desc_of,
                    "sourceKind": source_kind,
                    "category": category,
                    "autoHealed": healed,
                    "manualVerdict": mv_code,
                    "verdictBy": mv["updatedBy"] if mv else "",
                    "processes": procs_seen[:6],
                    "intercepted": icount,
                    "hits": int(r["hits"] or 0),
                    "bytes": int(r["total_bytes"] or 0),
                    "lastSeen": int(r["last_seen"] or 0),
                    "lastRule": r["last_rule"] or "",
                    "claudeProtected": bool(cl_prot),
                    "claudeThirdParty": bool(r["claude_third_party"]),
                }
            )
        deviation_breakdown = {
            "total": claude_intercepted,
            "highRisk": dev_high_risk,
            "devInfraNoise": dev_infra_noise,
            "manualResolved": dev_manual_resolved,
            "autoHealedHosts": dev_auto_healed,
            "uniqueHosts": len(dev_unique_hosts),
        }

        # 7. 24h x 7d Tactical Activity Heatmap Matrix (live hourly_activity_stats + historical fallback)
        hm_map: Dict[Tuple[str, int], Dict[str, int]] = {}
        hm_rows = db.execute(
            f"""
            SELECT day, hour,
                   SUM(guard_hits + fast_hits + direct_hits + reject_hits) AS hits,
                   SUM(guard_bytes + fast_bytes + direct_bytes) AS total_bytes,
                   SUM(intercepted_hits) AS intercepted
            FROM hourly_activity_stats
            WHERE {where_sql}
            GROUP BY day, hour
            """,
            params,
        ).fetchall()
        for r in hm_rows:
            k = (r["day"], int(r["hour"]))
            hm_map[k] = {
                "hits": int(r["hits"] or 0),
                "bytes": int(r["total_bytes"] or 0),
                "intercepted": int(r["intercepted"] or 0),
                "events": 0,
            }
        # Merge security events into heatmap cells (provides real hourly signal even before hourly_activity_stats existed)
        ev_hm_rows = db.execute(
            f"""
            SELECT ts, day, level, kind
            FROM security_events_log
            WHERE {where_sql}
            ORDER BY ts DESC
            LIMIT 800
            """,
            params,
        ).fetchall()
        for r in ev_hm_rows:
            h_i = _hour_int(int(r["ts"]))
            k = (r["day"], h_i)
            cell = hm_map.setdefault(k, {"hits": 0, "bytes": 0, "intercepted": 0, "events": 0})
            cell["events"] += 1
            if r["level"] in ("warn", "error", "critical") and r["kind"] == "rule":
                cell["intercepted"] = max(cell["intercepted"], 1)
        # If hourly_activity_stats has no rows for a day that exists in domain_daily_stats, seed last_seen hour buckets
        seeded_days = {d for (d, _) in hm_map.keys() if hm_map[(d, _)]["hits"] > 0}
        dom_hm_rows = db.execute(
            f"""
            SELECT day, last_seen, hit_count, upload + download AS total_bytes, claude_intercepted
            FROM domain_daily_stats
            WHERE {where_sql} AND last_seen > 0
            LIMIT 1200
            """,
            params,
        ).fetchall()
        for r in dom_hm_rows:
            if r["day"] in seeded_days:
                continue
            h_i = _hour_int(int(r["last_seen"]))
            k = (r["day"], h_i)
            cell = hm_map.setdefault(k, {"hits": 0, "bytes": 0, "intercepted": 0, "events": 0})
            cell["hits"] += int(r["hit_count"] or 0)
            cell["bytes"] += int(r["total_bytes"] or 0)
            cell["intercepted"] += int(r["claude_intercepted"] or 0)

        hm_days = sorted({d for (d, _) in hm_map.keys()} | {t["day"] for t in daily_trend})[-7:]
        if not hm_days:
            hm_days = [_day_str(int(time.time()))]
        hm_cells: List[Dict[str, Any]] = []
        max_intensity = 0
        peak_hour = 0
        peak_day = hm_days[-1]
        for d in hm_days:
            for h_i in range(24):
                c = hm_map.get((d, h_i), {"hits": 0, "bytes": 0, "intercepted": 0, "events": 0})
                intensity = c["hits"] + c["events"] * 4
                if intensity > max_intensity:
                    max_intensity = intensity
                    peak_hour = h_i
                    peak_day = d
                hm_cells.append(
                    {
                        "day": d,
                        "hour": h_i,
                        "hits": c["hits"],
                        "bytes": c["bytes"],
                        "intercepted": c["intercepted"],
                        "events": c["events"],
                        "intensity": intensity,
                    }
                )
        heatmap_matrix = {
            "days": hm_days,
            "cells": hm_cells,
            "maxIntensity": max_intensity,
            "peakHour": peak_hour,
            "peakDay": peak_day,
        }

        # 8. Data-driven Dual-Track Energy Sankey Flow (Sources -> Engines -> Exit Tracks)
        sankey_sources: List[Dict[str, Any]] = []
        if is_admin and len(by_user) > 1:
            for uo in by_user[:5]:
                sankey_sources.append(
                    {
                        "id": f"user:{uo['owner']}",
                        "label": uo["owner"],
                        "sub": f"{uo['deviceCount']} 设备 · 卸压 {uo['offloadPct']}%",
                        "guardBytes": uo["guardBytes"],
                        "fastBytes": uo["fastBytes"],
                        "directBytes": uo["directBytes"],
                        "intercepted": uo["claudeIntercepted"],
                        "hits": uo["totalHits"],
                    }
                )
        else:
            for app in top_apps[:5]:
                total_h = max(1, app["guardHits"] + app["fastHits"] + app["directHits"])
                b_total = app["upload"] + app["download"]
                sankey_sources.append(
                    {
                        "id": f"app:{app['processName']}",
                        "label": app["processName"],
                        "sub": f"{app['domainCount']} 域名 · {'强锁' if app['claudeProtected'] else (app['policy'] or '智能')}",
                        "guardBytes": int(b_total * (app["guardHits"] / total_h)),
                        "fastBytes": int(b_total * (app["fastHits"] / total_h)),
                        "directBytes": int(b_total * (app["directHits"] / total_h)),
                        "intercepted": app["claudeIntercepted"],
                        "hits": total_h,
                    }
                )
        if not sankey_sources:
            for ae in ai_ecosystem[:4]:
                if ae["hits"] > 0:
                    sankey_sources.append(
                        {
                            "id": f"ai:{ae['id']}",
                            "label": ae["name"],
                            "sub": f"{ae['hostCount']} 域名",
                            "guardBytes": ae["bytes"],
                            "fastBytes": 0,
                            "directBytes": 0,
                            "intercepted": ae["intercepted"],
                            "hits": ae["hits"],
                        }
                    )
        def _trk(name: str) -> Dict[str, int]:
            return track_summary.get(name) or {"hits": 0, "upload": 0, "download": 0}

        g_ssfp_t = _trk("guard_ssfp")
        g_std_t = _trk("guard")
        fast_t = _trk("fast")
        direct_t = _trk("direct")
        g_ssfp_b = g_ssfp_t["upload"] + g_ssfp_t["download"]
        g_std_b = g_std_t["upload"] + g_std_t["download"]
        fast_b = fast_t["upload"] + fast_t["download"]
        direct_b = direct_t["upload"] + direct_t["download"]
        sankey_flow = {
            "mode": "members" if (is_admin and len(by_user) > 1) else "apps",
            "sources": sankey_sources,
            "tracks": [
                {"id": "guard_ssfp", "label": "家宽抗指纹专线", "bytes": g_ssfp_b, "hits": g_ssfp_t["hits"]},
                {"id": "guard", "label": "固定家宽标准", "bytes": g_std_b, "hits": g_std_t["hits"]},
                {"id": "fast", "label": "极速单跳外网", "bytes": fast_b, "hits": fast_t["hits"]},
                {"id": "direct", "label": "国内/局域网直连", "bytes": direct_b, "hits": direct_t["hits"]},
                {"id": "intercepted", "label": "网络锁偏离拦截", "bytes": 0, "hits": claude_intercepted},
            ],
        }

        # 9. Proactive intelligence alerts derived from live telemetry
        alerts: List[Dict[str, Any]] = []
        if dev_high_risk > 0:
            alerts.append(
                {
                    "id": "claude-intercept",
                    "level": "warn",
                    "title": f"捕获 {dev_high_risk} 次高危风控/AI 偏离拦截" + (f"（另有 {dev_infra_noise} 次旧版开发派生噪声）" if dev_infra_noise > 0 else ""),
                    "detail": f"共涉及 {len(dev_unique_hosts)} 个域名；v2.6.30+ 客户端已自动将高危偏离热写入固定家宽规则，你也可在下方「偏离治理与下钻」一键远程处置。",
                }
            )
        elif claude_intercepted > 0:
            alerts.append(
                {
                    "id": "claude-intercept",
                    "level": "info",
                    "title": f"历史记录含 {claude_intercepted} 次开发工具派生偏离（均已归类为非风控噪声）",
                    "detail": "涉及 npm/GitHub/Docker 等开发仓库，升级客户端至 v2.6.30 后已自动免于误杀。",
                }
            )
        for chk in list(latest_checkups.values()):
            if chk.get("dnsblListed", 0) > 0:
                alerts.append(
                    {
                        "id": f"dnsbl-{chk['deviceId'][:8]}",
                        "level": "critical",
                        "title": f"{chk['deviceLabel']} 出口 IP 命中 DNSBL 黑名单 ({chk['dnsblListed']}/{chk['dnsblTotal']})",
                        "detail": f"出口 {chk['exitIP']} 出现黑名单记录，建议核查住宅出口状态。",
                    }
                )
            if chk.get("ippureOK") and chk.get("fraudScore", -1) > 35:
                alerts.append(
                    {
                        "id": f"fraud-{chk['deviceId'][:8]}",
                        "level": "warn",
                        "title": f"{chk['deviceLabel']} IPPure 风险分偏高 ({chk['fraudScore']}/100)",
                        "detail": f"当前评级：{chk.get('grade', '')}，建议密切观察严风控 AI 站点状态。",
                    }
                )
            if chk.get("leaksTotal", 0) > 0 and chk.get("leaksOK", 0) < chk.get("leaksTotal", 0):
                alerts.append(
                    {
                        "id": f"leak-{chk['deviceId'][:8]}",
                        "level": "warn",
                        "title": f"{chk['deviceLabel']} 出口防泄漏核验存在未通过项 ({chk['leaksOK']}/{chk['leaksTotal']})",
                        "detail": "请查看下方多设备体检矩阵，排查 DNS 泄漏或第三方代理套娃冲突。",
                    }
                )
        # Heavy non-AI domain burning > 200 MB of residential guard bandwidth
        # Automatically excludes recognized AI ecosystems AND any human-verified ai_guard/risk_guard/ignored domains
        heavy_non_ai = [
            it for it in heavy_guard_domains
            if it["bytes"] >= 200 * 1024 * 1024
            and not _match_ai_bucket(it["host"], 1 if it["claudeProtected"] else 0)
            and it.get("manualVerdict") not in ("ai_guard", "risk_guard", "ignored")
        ]
        if heavy_non_ai:
            top_v = heavy_non_ai[0]
            mb = round(top_v["bytes"] / (1024 * 1024))
            alerts.append(
                {
                    "id": "guard-vampire",
                    "level": "warn",
                    "host": top_v["host"],
                    "title": f"家宽大流量非 AI 域名提醒：{top_v['host']} ({mb} MB)",
                    "detail": f"系统自动判定有 {len(heavy_non_ai)} 个非 AI 域名占用超 200 MB 家宽；若确属 AI/核心业务可直接点右侧「人工标为 AI」消除误报。",
                }
            )

    return {
        "ok": True,
        "summary": {
            "totalHits": total_hits,
            "totalUpload": total_up,
            "totalDownload": total_down,
            "claudeHits": claude_hits,
            "claudeThirdPartyHits": claude_tp_hits,
            "claudeIntercepted": claude_intercepted,
            "deviceCount": len(by_device),
            "checkupCount": len(checkup_history),
            "guardUniqueHosts": guard_unique_hosts,
            "allUniqueHosts": all_unique_hosts,
            "tracks": track_summary,
        },
        "filterOptions": filter_options,
        "byUser": by_user,
        "bySubscription": by_sub,
        "byDevice": by_device,
        "topDomains": top_domains,
        "topApps": top_apps,
        "topHeavyDomains": top_heavy_domains,
        "heavyGuardDomains": heavy_guard_domains,
        "heavyFastDomains": heavy_fast_domains,
        "aiEcosystem": ai_ecosystem,
        "checkupHistory": checkup_history,
        "recentEvents": recent_events,
        "dailyTrend": daily_trend,
        "deviationDetails": deviation_details,
        "deviationBreakdown": deviation_breakdown,
        "domainVerdicts": domain_verdicts,
        "heatmapMatrix": heatmap_matrix,
        "sankeyFlow": sankey_flow,
        "alerts": alerts,
    }


def query_security_domains(
    is_admin: bool,
    username: str,
    allowed_fids: Sequence[str],
    req: Dict[str, Any],
    db_path: str = DEFAULT_DB_PATH,
    aliases: Sequence[str] = (),
    exclude: Sequence[str] = (),
) -> Dict[str, Any]:
    """Lightweight paginated & searchable domain drill-down / CSV export endpoint.
    Avoids recomputing overview charts, checkup snapshots, and AI rollups on every table filter/page click.
    """
    init_db(db_path)
    where_sql, params = _scope_clause(is_admin, username, allowed_fids, req, "day", aliases, exclude)
    dom_where = where_sql
    dom_params = list(params)

    track_filter = _clean_str(req.get("track"), 24).lower()
    if track_filter in ("guard_ssfp", "guard", "fast", "direct", "reject"):
        dom_where += " AND track = ?"
        dom_params.append(track_filter)
    elif track_filter == "guard_all":
        dom_where += " AND track IN ('guard_ssfp', 'guard')"
    if bool(req.get("claudeOnly")):
        dom_where += " AND claude_protected = 1"
    if bool(req.get("thirdPartyOnly")):
        dom_where += " AND claude_third_party = 1"
    if bool(req.get("interceptedOnly")):
        dom_where += " AND claude_intercepted > 0"
    ai_group = _clean_str(req.get("aiGroup"), 24).lower()
    if ai_group:
        ai_clause, ai_c_params = _ai_group_sql_clause(ai_group)
        if ai_clause:
            dom_where += " AND " + ai_clause
            dom_params.extend(ai_c_params)

    search = _clean_str(req.get("search"), 120).lower()
    if search:
        like_pat = f"%{search}%"
        dom_where += " AND (LOWER(host) LIKE ? OR LOWER(processes_json) LIKE ? OR LOWER(last_rule) LIKE ?)"
        dom_params.extend([like_pat, like_pat, like_pat])

    is_export = bool(req.get("export"))
    page = max(1, _nonneg_int(req.get("page"), 10000) or 1)
    page_size = _nonneg_int(req.get("pageSize"), 200) or 30
    if is_export:
        page = 1
        page_size = 2000
    offset = (page - 1) * page_size
    order_sql = "(SUM(upload) + SUM(download)) DESC, hits DESC" if _clean_str(req.get("sortBy"), 16) == "bytes" else "hits DESC, last_seen DESC"

    with closing(_connect(db_path)) as db:
        cnt_row = db.execute(
            f"SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM domain_daily_stats WHERE {dom_where} GROUP BY host, track)",
            dom_params,
        ).fetchone()
        total = int((cnt_row["cnt"] if cnt_row else 0) or 0)

        rows = db.execute(
            f"""
            SELECT host, track,
                   SUM(hit_count) AS hits,
                   SUM(upload) AS up,
                   SUM(download) AS down,
                   MIN(first_seen) AS first_seen,
                   MAX(last_seen) AS last_seen,
                   MAX(claude_protected) AS claude_protected,
                   MAX(claude_third_party) AS claude_third_party,
                   SUM(claude_intercepted) AS claude_intercepted,
                   MAX(last_rule) AS last_rule,
                   MAX(descendant_of) AS descendant_of,
                   GROUP_CONCAT(processes_json, char(10)) AS procs_blob,
                   COUNT(DISTINCT device_id) AS device_count
            FROM domain_daily_stats
            WHERE {dom_where}
            GROUP BY host, track
            ORDER BY {order_sql}
            LIMIT ? OFFSET ?
            """,
            dom_params + [page_size, offset],
        ).fetchall()

        def _unpack_procs(blob: Any, limit: int = 8) -> List[str]:
            out: List[str] = []
            seen: set = set()
            for part in str(blob or "").split("\n"):
                part = part.strip()
                if not part:
                    continue
                try:
                    arr = json.loads(part)
                except Exception:
                    continue
                if isinstance(arr, list):
                    for item in arr:
                        s = str(item or "").strip()
                        if s and s not in seen:
                            seen.add(s)
                            out.append(s)
                            if len(out) >= limit:
                                return out
            return out

        items = [
            {
                "host": r["host"],
                "track": r["track"],
                "hitCount": int(r["hits"] or 0),
                "upload": int(r["up"] or 0),
                "download": int(r["down"] or 0),
                "firstSeen": int(r["first_seen"] or 0),
                "lastSeen": int(r["last_seen"] or 0),
                "claudeProtected": bool(r["claude_protected"]),
                "claudeThirdParty": bool(r["claude_third_party"]),
                "claudeIntercepted": int(r["claude_intercepted"] or 0),
                "lastRule": r["last_rule"] or "",
                "descendantOf": r["descendant_of"] or "",
                "processes": _unpack_procs(r["procs_blob"]),
                "deviceCount": int(r["device_count"] or 0),
            }
            for r in rows
        ]

    return {
        "ok": True,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "items": items,
    }
