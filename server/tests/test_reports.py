"""Acumulados y exportacion en hora local, sin requerir PostgreSQL."""
import csv
import io
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.database import Base, get_database
from app.models import Branch, Camera, CountEvent
from app.reports import LOCAL_TIMEZONE, router


class ReportCutoffTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://", connect_args={"check_same_thread": False},
            poolclass=StaticPool
        )
        Base.metadata.create_all(self.engine)
        self.addCleanup(self.engine.dispose)
        with Session(self.engine) as database:
            database.add_all([
                Branch(id=1, name="LOCAL A"), Branch(id=2, name="LOCAL B"),
                Camera(id=1, branch_id=1, name="CAM_A1"),
                Camera(id=2, branch_id=1, name="CAM_A2"),
                Camera(id=3, branch_id=2, name="CAM_B1")
            ])
            database.flush()
            fixtures = [
                (1, "2026-12-02T23:59:59", "IN"),  # Fuera del rango local.
                (1, "2026-12-03T00:00:00", "IN"),
                (1, "2026-12-03T10:59:59.999999", "IN"),
                (1, "2026-12-03T11:00:00", "OUT"),
                (2, "2026-12-03T12:00:00", "IN"),
                (1, "2026-12-03T23:59:59", "OUT"),  # Dia 4 UTC, dia 3 local.
                (3, "2026-12-03T08:00:00", "IN"),
                (3, "2026-12-03T09:00:00", "IN"),
                (3, "2026-12-03T10:00:00", "OUT"),
                (1, "2026-12-04T00:00:00", "OUT"),
                (1, "2026-12-04T10:59:59.999000", "IN"),
                (1, "2026-12-04T11:00:00", "IN"),
                (1, "2026-12-04T11:59:59", "OUT"),
                (1, "2026-12-04T18:00:00", "IN"),
                (2, "2026-12-04T22:00:00", "IN"),
                (3, "2026-12-04T10:00:00", "IN"),
                (3, "2026-12-04T10:30:00", "OUT"),
                (3, "2026-12-04T11:00:00", "OUT"),
                (1, "2026-12-05T00:00:00", "IN"),  # Fuera del rango local.
            ]
            for camera_id, local_time, event_type in fixtures:
                database.add(CountEvent(
                    event_uuid=str(uuid4()), branch_id=2 if camera_id == 3 else 1,
                    camera_id=camera_id, event_type=event_type,
                    occurred_at=datetime.fromisoformat(local_time).replace(
                        tzinfo=LOCAL_TIMEZONE
                    ).astimezone(timezone.utc)
                ))
            database.commit()

        def get_test_database():
            with Session(self.engine) as database:
                yield database

        self.app = FastAPI()
        self.app.mount("/static", StaticFiles(
            directory=str(Path(__file__).resolve().parents[1] / "app" / "static")
        ), name="static")
        self.app.include_router(router)
        self.app.dependency_overrides[get_database] = get_test_database

        @self.app.middleware("http")
        async def test_user(request, call_next):
            request.state.user = SimpleNamespace(id=7, role="SUPERVISOR", full_name="Operador")
            return await call_next(request)

        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)

    def response(self, endpoint="/api/reports/data", **filters):
        params = {"start_date": "2026-12-03", "end_date": "2026-12-04", **filters}
        return self.client.get(endpoint, params=params)

    def report(self, **filters):
        response = self.response(**filters)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def csv_rows(self, **filters):
        response = self.response("/api/reports/export.csv", **filters)
        self.assertEqual(response.status_code, 200, response.text)
        rows = list(csv.DictReader(io.StringIO(
            response.content.decode("utf-8-sig")
        ), delimiter=";"))
        return response, rows

    def assert_consistent(self, data):
        totals = data["totals"]
        self.assertEqual(totals["entries"] + totals["exits"], totals["traffic"])
        self.assertEqual(totals["events"], totals["traffic"])
        for key in ("daily", "weekly", "monthly", "hourly"):
            self.assertEqual(sum(data[key]["in"]), totals["entries"])
            self.assertEqual(sum(data[key]["out"]), totals["exits"])
        self.assertEqual(sum(r["entries"] for r in data["branches"]), totals["entries"])
        self.assertEqual(sum(r["exits"] for r in data["branches"]), totals["exits"])

    def test_default_report_preserves_full_range(self):
        data = self.report()
        self.assertEqual(data["totals"]["entries"], 10)
        self.assertEqual(data["totals"]["exits"], 7)
        self.assertEqual(data["branches"][0]["branch_name"], "LOCAL A")
        self.assertIsNone(data["filters"]["cutoff_hour"])
        self.assertIsNone(data["filters"]["cutoff_date"])
        self.assert_consistent(data)

    def test_hour_cutoff_is_exact_and_applies_to_each_local_day(self):
        data = self.report(cutoff_hour=11)
        self.assertEqual(data["totals"]["entries"], 6)
        self.assertEqual(data["totals"]["exits"], 3)
        self.assertEqual(data["totals"]["inside"], 3)
        self.assertEqual(data["hourly"]["in"][0], 1)
        self.assertEqual(data["hourly"]["out"][0], 1)
        self.assertFalse(any(data["hourly"]["in"][11:]))
        self.assertFalse(any(data["hourly"]["out"][11:]))
        self.assertTrue(all(row["time"] < "11:00:00" for row in data["detail"]))
        self.assert_consistent(data)

    def test_cutoff_recalculates_ranking_and_insights(self):
        data = self.report(cutoff_hour=11)
        self.assertEqual([(r["branch_name"], r["traffic"]) for r in data["branches"]], [
            ("LOCAL B", 5), ("LOCAL A", 4)
        ])
        insights = data["insights"]
        self.assertEqual(insights["busiest_branch"]["branch_id"], 2)
        self.assertEqual(insights["average_daily_traffic"], 4.5)
        self.assertEqual(insights["average_active_hour_traffic"], 2.25)
        self.assertEqual(insights["peak_hour"], "10:00 - 11:00")
        self.assertEqual(insights["peak_hour_traffic"], 5)
        self.assertEqual(insights["peak_day"], "2026-12-03")
        self.assertEqual(insights["peak_day_traffic"], 5)

    def test_midnight_cutoff_and_full_day_reset(self):
        empty = self.report(cutoff_hour=0)
        self.assertEqual(empty["totals"]["traffic"], 0)
        self.assertEqual(empty["branches"], [])
        self.assertIsNone(empty["insights"]["peak_hour"])
        self.assert_consistent(empty)
        for filters in ({}, {"cutoff_hour": 24}):
            self.assertEqual(self.report(**filters)["totals"]["traffic"], 17)

    def test_branch_camera_and_type_filters_are_preserved(self):
        branch = self.report(cutoff_hour=11, branch_id=1)
        self.assertEqual(branch["totals"]["traffic"], 4)
        self.assertEqual([r["branch_id"] for r in branch["branches"]], [1])
        data = self.report(cutoff_hour=11, branch_id=1, camera_id=1, event_type="OUT")
        self.assertEqual(data["totals"]["entries"], 0)
        self.assertEqual(data["totals"]["exits"], 1)
        self.assertEqual(data["detail"][0]["date"], "2026-12-04")
        self.assertEqual(data["detail"][0]["time"], "00:00:00.000")
        self.assert_consistent(data)

    def test_date_cutoff_includes_selected_day_in_local_time(self):
        data = self.report(cutoff_date="2026-12-03")
        self.assertEqual(data["totals"]["traffic"], 8)
        self.assertEqual(data["daily"]["labels"], ["2026-12-03"])
        self.assertEqual(data["detail"][0]["time"], "23:59:59.000")
        self.assertEqual(data["insights"]["average_daily_traffic"], 8)
        self.assert_consistent(data)
        self.assertEqual(self.report(cutoff_date="2026-12-03", cutoff_hour=11)["totals"]["traffic"], 5)

    def test_summary_and_csv_are_not_limited_to_visible_detail(self):
        data = self.report(cutoff_hour=11, detail_limit=2)
        self.assertEqual(data["totals"]["traffic"], 9)
        self.assertEqual(len(data["detail"]), 2)
        self.assertTrue(data["detail_truncated"])
        response, rows = self.csv_rows(cutoff_hour=11)
        self.assertEqual(len(rows), 9)
        self.assertEqual(sum(row["Tipo"] == "IN" for row in rows), 6)
        self.assertTrue(all(row["Hora"] < "11:00:00" for row in rows))
        self.assertIn("_hasta_1100.csv", response.headers["content-disposition"])

    def test_csv_respects_combined_cutoff_and_filters(self):
        filters = {"cutoff_date": "2026-12-03", "cutoff_hour": 11,
                   "branch_id": 2, "camera_id": 3, "event_type": "IN"}
        data = self.report(**filters)
        _, rows = self.csv_rows(**filters)
        self.assertEqual(len(rows), data["totals"]["traffic"])
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(row["Sucursal"] == "LOCAL B" and row["Fecha"] == "03/12/2026" for row in rows))

    def test_invalid_cutoffs_are_rejected_by_both_endpoints(self):
        for endpoint in ("/api/reports/data", "/api/reports/export.csv"):
            for filters in (
                {"cutoff_hour": -1}, {"cutoff_hour": 25}, {"cutoff_hour": "abc"},
                {"cutoff_date": "2026-12-02"}, {"cutoff_date": "2026-12-05"},
                {"start_date": "2026-12-05"},
                {"start_date": "2025-01-01", "cutoff_date": "2025-01-02"}
            ):
                with self.subTest(endpoint=endpoint, filters=filters):
                    self.assertEqual(self.response(endpoint, **filters).status_code, 422)

    def test_page_renders_cutoff_controls_and_serves_script(self):
        response = self.client.get("/reports")
        self.assertEqual(response.status_code, 200)
        self.assertIn('id="cutoffSelect"', response.text)
        self.assertIn('id="clearCutoffButton"', response.text)
        self.assertIn("/static/reports.js?v=1", response.text)
        self.assertEqual(self.client.get("/static/reports.js").status_code, 200)


if __name__ == "__main__":
    unittest.main()
