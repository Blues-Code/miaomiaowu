import os
import tempfile
import time
import unittest

import security_telemetry as st


class TestSecurityTelemetry(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "sec.db")
        st.init_db(self.db)

    def tearDown(self):
        self.tmp.cleanup()

    def test_ingest_delta_dedup_and_multitenant_isolation(self):
        now = int(time.time())
        wei_dev = {"owner": "wei", "fid": "1", "device_id": "dev-wei-mac", "device_label": "Wei MacBook", "os": "darwin"}
        lei_dev = {"owner": "lei", "fid": "2", "device_id": "dev-lei-win", "device_label": "Lei PC", "os": "windows"}

        res1 = st.ingest_security_sync(
            wei_dev,
            {
                "agentVersion": "2.6.20",
                "splitMode": "smart",
                "ssfpEnabled": True,
                "expectedExit": "198.51.100.1",
                "checkup": {
                    "checkedAt": now - 60,
                    "splitMode": "smart",
                    "listedCount": 0,
                    "blacklists": [{"provider": "Spamhaus", "listed": False}],
                    "ippure": {
                        "ok": True, "ip": "198.51.100.1", "fraudScore": 11, "grade": "极纯净",
                        "isResidential": True, "isBroadcast": False, "asn": 7018, "org": "AT&T",
                        "countryCode": "US", "city": "Irvine", "latencyMs": 720,
                    },
                    "leaks": [
                        {"id": "exit-lock", "ok": True},
                        {"id": "ipv6-block", "ok": True},
                        {"id": "domestic-direct", "ok": True},
                        {"id": "kill-switch", "ok": True},
                    ],
                    "services": [
                        {"id": "claude", "group": "ai", "status": "ok", "latencyMs": 650},
                        {"id": "github", "group": "dev", "status": "ok", "latencyMs": 180},
                    ],
                },
                "domainDeltas": [
                    {
                        "host": "api.anthropic.com", "track": "guard_ssfp", "hitDelta": 10,
                        "uploadDelta": 1000, "downloadDelta": 5000, "firstSeen": now - 120, "lastSeen": now - 10,
                        "processes": ["claude.exe"], "lastRule": "Claude 全系铁锁拦截", "claudeProtected": True,
                    },
                    {
                        "host": "http-intake.logs.us5.datadoghq.com", "track": "guard_ssfp", "hitDelta": 3,
                        "uploadDelta": 300, "downloadDelta": 900, "firstSeen": now - 100, "lastSeen": now - 5,
                        "processes": ["claude.exe"], "lastRule": "Claude 全系铁锁拦截",
                        "claudeProtected": True, "claudeThirdParty": True, "interceptedDelta": 1,
                    },
                ],
                "appDeltas": [
                    {
                        "processKey": "name|claude", "processName": "Claude Code CLI", "policy": "guard",
                        "includeChildren": True, "networkLock": True, "claudeProtected": True,
                        "guardDelta": 13, "interceptedDelta": 1, "uploadDelta": 1300, "downloadDelta": 5900,
                        "domainCount": 2, "topHosts": ["api.anthropic.com"], "descendants": ["chrome-devtools-mcp"],
                        "lastSeen": now - 5,
                    }
                ],
                "events": [
                    {"time": now - 30, "kind": "rule", "level": "warn", "title": "网络锁已拦截偏离家宽连接", "detail": "claude -> datadog"}
                ],
            },
            db_path=self.db,
        )
        self.assertEqual(res1["stored"], {"checkup": 1, "domains": 2, "apps": 1, "events": 1})

        # Second incremental delta + duplicate checkup/event must accumulate deltas without duplicating checkup/event
        res2 = st.ingest_security_sync(
            wei_dev,
            {
                "agentVersion": "2.6.20",
                "checkup": {"checkedAt": now - 60, "ippure": {"ok": True}},
                "domainDeltas": [
                    {"host": "api.anthropic.com", "track": "guard_ssfp", "hitDelta": 5, "uploadDelta": 500, "downloadDelta": 2500, "lastSeen": now, "claudeProtected": True}
                ],
                "events": [
                    {"time": now - 30, "kind": "rule", "level": "warn", "title": "网络锁已拦截偏离家宽连接", "detail": "claude -> datadog"}
                ],
            },
            db_path=self.db,
        )
        self.assertEqual(res2["stored"], {"checkup": 0, "domains": 1, "apps": 0, "events": 0})

        # Second tenant (lei)
        st.ingest_security_sync(
            lei_dev,
            {
                "agentVersion": "2.6.20",
                "domainDeltas": [
                    {"host": "chatgpt.com", "track": "guard_ssfp", "hitDelta": 7, "uploadDelta": 700, "downloadDelta": 1400, "lastSeen": now}
                ],
            },
            db_path=self.db,
        )

        # Admin sees both users, subscriptions, devices
        admin_view = st.query_security_analytics(True, "wei", ["1", "2"], {"days": 7}, db_path=self.db)
        self.assertEqual(admin_view["summary"]["totalHits"], 25)
        self.assertEqual(admin_view["summary"]["claudeHits"], 18)
        self.assertEqual(admin_view["summary"]["claudeThirdPartyHits"], 3)
        self.assertEqual(admin_view["summary"]["claudeIntercepted"], 1)
        self.assertEqual(len(admin_view["byUser"]), 2)
        self.assertEqual(len(admin_view["bySubscription"]), 2)
        self.assertEqual(len(admin_view["byDevice"]), 2)
        self.assertEqual(len(admin_view["checkupHistory"]), 1)
        self.assertTrue(admin_view["checkupHistory"][0]["ipv6Blocked"])
        self.assertEqual(admin_view["checkupHistory"][0]["aiOK"], 1)

        # Normal user (lei) strictly sees ONLY lei / fid=2 even if requesting owner=wei or fid=1
        lei_view = st.query_security_analytics(False, "lei", ["2"], {"owner": "wei", "days": 7}, db_path=self.db)
        self.assertEqual(lei_view["summary"]["totalHits"], 7)
        self.assertEqual(len(lei_view["byDevice"]), 1)
        self.assertEqual(lei_view["byDevice"][0]["owner"], "lei")
        self.assertEqual(len(lei_view["checkupHistory"]), 0)

        # Normal user requesting unauthorized fid gets empty
        lei_unauth = st.query_security_analytics(False, "lei", ["2"], {"fid": "1", "days": 7}, db_path=self.db)
        self.assertEqual(lei_unauth["summary"]["totalHits"], 0)

        # Verify topApps is returned, filterOptions stays full when filtering one owner, and AI matching avoids substring false positives
        self.assertGreaterEqual(len(admin_view["topApps"]), 1)
        filtered = st.query_security_analytics(True, "wei", ["1", "2"], {"days": 7, "owner": "wei"}, db_path=self.db)
        self.assertEqual(len(filtered["byUser"]), 1)
        self.assertEqual(len(filtered["filterOptions"]["owners"]), 2)
        self.assertEqual(len(filtered["filterOptions"]["devices"]), 2)
        self.assertIsNone(st._match_ai_bucket("box.airbnb.com", 0))
        self.assertEqual(st._match_ai_bucket("api.x.ai", 0), "other_ai")
        self.assertEqual(st._match_ai_bucket("chatgpt.com", 0), "openai")

        # Inverted custom dates auto-swap instead of returning empty
        day_today = st._day_str(now)
        day_prev = st._day_str(now - 86400)
        swapped = st.query_security_analytics(True, "wei", ["1", "2"], {"startDate": day_today, "endDate": day_prev}, db_path=self.db)
        self.assertEqual(swapped["summary"]["totalHits"], 25)

        # Verify byUser byte breakdown + lightweight securityDomains pagination/search/isolation
        wei_user = next(u for u in admin_view["byUser"] if u["owner"] == "wei")
        self.assertGreater(wei_user["guardBytes"], 0)
        self.assertIn("offloadPct", wei_user)
        dom_page = st.query_security_domains(True, "wei", ["1", "2"], {"days": 7, "page": 1, "pageSize": 1, "search": "anthropic"}, db_path=self.db)
        self.assertEqual(dom_page["total"], 1)
        self.assertEqual(dom_page["items"][0]["host"], "api.anthropic.com")
        lei_dom = st.query_security_domains(False, "lei", ["2"], {"days": 7, "search": "anthropic"}, db_path=self.db)
        self.assertEqual(lei_dom["total"], 0)

        # Verify P1 additions: deviationDetails classification, heatmapMatrix, and sankeyFlow
        self.assertGreaterEqual(len(admin_view["deviationDetails"]), 1)
        self.assertEqual(admin_view["deviationDetails"][0]["category"], "risk_telemetry")
        self.assertEqual(admin_view["deviationBreakdown"]["highRisk"], 1)
        self.assertEqual(admin_view["deviationBreakdown"]["devInfraNoise"], 0)
        self.assertGreaterEqual(len(admin_view["heatmapMatrix"]["cells"]), 24)
        self.assertGreater(admin_view["heatmapMatrix"]["maxIntensity"], 0)
        self.assertEqual(admin_view["sankeyFlow"]["mode"], "members")
        self.assertEqual(len(admin_view["sankeyFlow"]["sources"]), 2)
        self.assertEqual(len(admin_view["sankeyFlow"]["tracks"]), 5)

        # Verify Gemini hyphenated cloudcode-pa auto-detection + persistent human-in-the-loop domain verdicts
        self.assertEqual(st._match_ai_bucket("daily-cloudcode-pa.googleapis.com", 0), "gemini")
        self.assertEqual(st._match_ai_bucket("autopush-cloudcode-pa.googleapis.com", 0), "gemini")
        v_res = st.set_domain_verdict(True, "wei", {"host": "http-intake.logs.us5.datadoghq.com", "verdict": "ignored"}, db_path=self.db)
        self.assertTrue(v_res["ok"])
        after_v = st.query_security_analytics(True, "wei", ["1", "2"], {"days": 7}, db_path=self.db)
        self.assertEqual(after_v["deviationBreakdown"]["highRisk"], 0)
        self.assertEqual(after_v["deviationBreakdown"]["manualResolved"], 1)
        self.assertEqual(after_v["deviationDetails"][0]["manualVerdict"], "ignored")
        self.assertEqual(len(after_v["domainVerdicts"]), 1)
        # Revert back to automatic judgment
        st.set_domain_verdict(True, "wei", {"host": "http-intake.logs.us5.datadoghq.com", "verdict": "auto"}, db_path=self.db)
        reverted = st.query_security_analytics(True, "wei", ["1", "2"], {"days": 7}, db_path=self.db)
        self.assertEqual(reverted["deviationBreakdown"]["highRisk"], 1)
        self.assertEqual(len(reverted["domainVerdicts"]), 0)


if __name__ == "__main__":
    unittest.main()
