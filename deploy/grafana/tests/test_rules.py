"""규칙 원본·생성기 시험. 식의 뜻(블루·그린, 처음 생기는 시리즈 등)은 promtool 시험(rules_test.yaml)이 본다"""
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import rules  # noqa: E402

DATASOURCES = {"prom": "prom-uid", "loki": "loki-uid"}
RULES = rules.build_rules()


class RuleSourceTest(unittest.TestCase):

    def test_uid는_겹치지_않고_Grafana가_받는_모양이다(self):
        uids = [r.uid for r in RULES]
        self.assertEqual(len(uids), len(set(uids)))
        for uid in uids:
            self.assertRegex(uid, r"^[a-zA-Z0-9_-]{1,40}$")

    def test_규칙마다_대응_안내가_있다(self):
        for r in RULES:
            self.assertTrue(r.summary and r.runbook, r.uid)

    def test_앱_지표_끊김만_데이터_없음을_알림으로_본다(self):
        # 나머지는 조건을 넘는 시리즈만 남기는 식이라 비어 있는 게 정상이다
        no_data_alerting = [r.uid for r in RULES if r.no_data == "Alerting"]
        self.assertEqual(no_data_alerting, ["cb-app-down"])

    def test_규칙마다_왜_문제와_먼저_볼_것이_있다(self):
        # Slack 본문의 '왜 문제'·'먼저 볼 것' 줄이 된다. 비면 알림이 무엇을 할지 말해 주지 못한다(PagerDuty 알림 원칙)
        for r in RULES:
            self.assertTrue(r.impact.strip(), f"{r.uid}: impact")
            self.assertTrue(r.first_check.strip(), f"{r.uid}: first_check")

    def test_featured_요약은_한국어_이름이다(self):
        # LOAN·BESTSELLER·NEW 같은 내부 이름 대신 화면에 보이는 섹션 이름으로 읽혀야 한다
        featured = [r for r in RULES if r.uid.startswith("cb-featured-")]
        self.assertEqual(len(featured), 3)
        for r in featured:
            self.assertIn(rules.FEATURED_NAME, r.summary, r.uid)
            self.assertNotIn("featured {{", r.summary, r.uid)
        self.assertIn('"LOAN" }}인기대출', rules.FEATURED_NAME)

    def test_예산_알림은_공급자별로_무엇이_막히는지_말한다(self):
        # kakao가 막히면 빈 칸이 아니라 검색창 검색 자체가 503이다 — 즉시 등급에서 가장 심한 경우를 줄여 말하면 안 된다
        self.assertIn('"kakao" }}검색창 검색이 503', rules.BUDGET_EFFECT)
        self.assertIn('"datanaru" }}', rules.BUDGET_EFFECT)
        for uid in ("cb-budget-blocked", "cb-budget-80"):
            self.assertIn(rules.BUDGET_EFFECT, next(r for r in RULES if r.uid == uid).impact, uid)

    def test_만료_요약은_사람이_읽는_시간이다(self):
        # 값은 만료 뒤 지난 초(예: 4209) — 그대로 두면 'A=4209'처럼 읽을 수 없다
        expired = next(r for r in RULES if r.uid == "cb-featured-expired")
        self.assertIn("humanizeDuration $values.A.Value", expired.summary)

    def test_요약의_라벨은_식이_남기는_라벨이다(self):
        # {{ $labels.section }}을 쓰는데 식이 section으로 묶지 않으면 Slack에 빈 값이 나간다
        for r in RULES:
            for label in re.findall(r"\$labels\.(\w+)", r.summary + " ".join(r.runbook) + r.impact + r.first_check):
                kept = (re.search(rf"by \([^)]*\b{label}\b", r.expr)
                        or f'"{label}", "' in r.expr  # label_replace로 단 라벨
                        # 묶지 않는 서버 규칙은 node_filesystem 시리즈의 라벨이 그대로 남는다
                        or (label == "mountpoint" and "node_filesystem" in r.expr and "sum" not in r.expr))
                self.assertTrue(kept, f"{r.uid}: $labels.{label}")

    def test_요약의_값은_읽기_쉬운_모양이다(self):
        # 날것({{ $values.A }})이면 비율이 0.1834, 건수가 2.98처럼 나온다
        for r in RULES:
            self.assertNotIn("{{ $values.A }}", r.summary, r.uid)
        for uid in ("cb-server-5xx-burn", "cb-section-failed-burn", "cb-client-slow-burn", "cb-elibrary-vendor-changed"):
            self.assertIn(rules.PCT, next(r for r in RULES if r.uid == uid).summary, uid)

    def test_사라짐_감시는_규칙이_보는_앱_지표를_다_덮는다(self):
        missing = next(r for r in RULES if r.uid == "cb-app-metrics-missing")
        watched = set(re.findall(r"absent\((\w+)\{", missing.expr))
        self.assertEqual(watched, set(re.findall(r'"metric", "(\w+)"', missing.expr)), "라벨과 지표 이름이 짝이 맞아야 한다")
        lazy = {m for r in RULES for m in r.lazy_metrics}
        for r in RULES:
            if r.datasource != "prom" or r is missing:
                continue
            for m in rules.metric_names(r.expr):
                if m == "up" or m.startswith("node_"):
                    continue
                self.assertTrue(m in watched or m in lazy, f"{r.uid}: {m}가 감시에서 빠짐(평소 없으면 lazy_metrics에)")

    def test_비율_규칙은_대상마다_최소_건수_조건이_있다(self):
        r = next(r for r in RULES if r.uid == "cb-section-failed-burn")
        for section in ("PUBLIC_LIBRARY", "NEW_BOOK", "SUBSCRIPTION"):
            self.assertRegex(r.expr, rf'section="{section}"\}}\[1h\]\)\) >= \d+')
            self.assertRegex(r.expr, rf'section="{section}"\}}\[6h\]\)\) >= \d+')
        self.assertNotIn("USED_BOOK", r.expr)

    def test_5xx_분모에서_합성_요청을_뺀다(self):
        r = next(r for r in RULES if r.uid == "cb-server-5xx-burn")
        self.assertIn('uri=~"/api/.+", uri!="/api/health"', r.expr)
        self.assertNotIn("actuator", r.expr)

    def test_디스크_규칙의_값은_꽉_찼을_때_0이_되지_않는다(self):
        # 조건 B가 'A > 0'이라 A의 값이 0이면 조건을 넘었는데도 안 울린다(여유 비율을 돌려주면 여유 0%에서 그랬다).
        # 다른 규칙은 값이 비율·건수·사용량이라 울릴 때 늘 양수다(2차 리뷰에서 하나씩 확인)
        disk = [r for r in RULES if "node_filesystem" in r.expr]
        self.assertTrue(disk)
        for r in disk:
            self.assertIn("100 - node_filesystem_avail_bytes", r.expr, f"{r.uid}: 값은 사용 비율이어야 한다")

    def test_예산_게이지는_칸끼리_더하지_않는다(self):
        # 각 칸이 DB 합계를 반영해 이미 전체 사용량이라 sum이면 2배가 된다
        for uid in ("cb-budget-blocked", "cb-budget-80"):
            r = next(r for r in RULES if r.uid == uid)
            self.assertNotRegex(r.expr, r"sum[^(]*\(external_budget")
            self.assertIn("max by (provider) (external_budget_used", r.expr)


class GrafanaJsonTest(unittest.TestCase):

    def setUp(self):
        self.groups = rules.grafana_groups("folder-uid", DATASOURCES)

    def test_등급마다_묶음_하나와_연락처(self):
        self.assertEqual(set(self.groups), {"checkbook-urgent", "checkbook-info"})
        receivers = {g: {r["notification_settings"]["receiver"] for r in body["rules"]}
                     for g, body in self.groups.items()}
        self.assertEqual(receivers, {"checkbook-urgent": {"slack-urgent"}, "checkbook-info": {"slack-info"}})
        self.assertEqual(sum(len(b["rules"]) for b in self.groups.values()), len(RULES))

    def test_알림_주석은_다섯_칸이고_등급_문구를_싣는다(self):
        # Slack 템플릿(slack.tmpl)이 이 이름들을 읽는다. 등급 문구는 '언제까지' 줄이 된다
        by_uid = {r.uid: r for r in RULES}
        for body in self.groups.values():
            for g in body["rules"]:
                source = by_uid[g["uid"]]
                notes = g["annotations"]
                self.assertEqual(set(notes), set(rules.ANNOTATION_KEYS), g["uid"])
                self.assertEqual(notes["urgency"], rules.TIERS[source.tier]["urgency"], g["uid"])
                self.assertEqual(notes["impact"], source.impact, g["uid"])
                self.assertEqual(notes["first_check"], source.first_check, g["uid"])
        self.assertNotEqual(rules.TIERS[rules.URGENT]["urgency"], rules.TIERS[rules.INFO]["urgency"])

    def test_규칙_모양(self):
        for body in self.groups.values():
            self.assertEqual(body["interval"], 60)
            for r in body["rules"]:
                self.assertEqual(r["folderUID"], "folder-uid")
                self.assertEqual(r["ruleGroup"], body["title"])
                self.assertEqual(r["condition"], "B")
                self.assertEqual(r["execErrState"], "Error", "깨진 질의가 조용히 넘어가면 안 된다")
                query, condition = r["data"]
                self.assertEqual(condition["datasourceUid"], "__expr__")
                self.assertEqual(condition["model"]["expression"], "A")
                self.assertIn(query["datasourceUid"], DATASOURCES.values())

    def test_로그_규칙은_Loki_데이터_소스(self):
        error_log = next(r for b in self.groups.values() for r in b["rules"] if r["uid"] == "cb-error-log")
        self.assertEqual(error_log["data"][0]["datasourceUid"], "loki-uid")
        self.assertEqual(error_log["data"][0]["model"]["queryType"], "instant")


class PromtoolTest(unittest.TestCase):

    def test_같은_식에_조건을_붙이고_로그_규칙은_뺀다(self):
        out = rules.promtool_rules()["groups"][0]["rules"]
        by_uid = {r["alert"]: r for r in out}
        self.assertNotIn("cb-error-log", by_uid)
        self.assertEqual(len(out), len([r for r in RULES if r.datasource == "prom"]))
        app_down = next(r for r in RULES if r.uid == "cb-app-down")
        self.assertEqual(by_uid["cb-app-down"]["expr"], f"({app_down.expr}) < 1")
        self.assertEqual(by_uid["cb-app-down"]["for"], "3m")


if __name__ == "__main__":
    unittest.main()
