"""Autorizacion de solo lectura y descarga HTTP del notificador, sin PostgreSQL."""
import io
import json
import unittest
import zipfile
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth import create_session_token, parse_session_token
from app.config import settings
from app.database import get_database
from app.security import WebAuthMiddleware
from app.windows_alerts import (
    TOKEN_SECONDS, create_notifier_token, parse_notifier_token, router
)


def make_user():
    return SimpleNamespace(
        id=7, username="operador", full_name="Operador", role="VIEWER",
        active=True, must_change_password=False, password_hash="hash-salteado-de-prueba"
    )


class WindowsAlertsTests(unittest.TestCase):
    def setUp(self):
        self.user = make_user()
        self.database = SimpleNamespace(get=lambda model, uid: self.user if uid == 7 else None)
        self.app = FastAPI()
        self.app.add_middleware(WebAuthMiddleware)
        self.app.include_router(router)
        self.app.dependency_overrides[get_database] = lambda: self.database
        self.client = TestClient(self.app, base_url="http://192.168.100.16:8000")

    def test_tokens_have_separate_scope_and_expire(self):
        with patch("app.windows_alerts.time.time", return_value=1000):
            token, expires = create_notifier_token(self.user)
            self.assertEqual(expires, 1000 + TOKEN_SECONDS)
            self.assertEqual(parse_notifier_token(token)["uid"], 7)
            self.assertIsNone(parse_notifier_token(token + "x"))
            self.assertIsNone(parse_notifier_token("invalid"))
            self.assertIsNone(parse_notifier_token("x" * 2049))
            self.assertIsNone(parse_notifier_token(create_session_token(self.user)))
            self.assertIsNone(parse_session_token(token))
        with patch("app.windows_alerts.time.time", return_value=expires):
            self.assertIsNone(parse_notifier_token(token))

    def test_native_status_requires_its_own_authorization(self):
        self.assertEqual(self.client.get("/api/camera-alerts/status").status_code, 401)
        token = create_session_token(self.user)
        self.assertEqual(self.client.get("/api/camera-alerts/status", headers={"Authorization": "Bearer " + token}).status_code, 401)
        token, _ = create_notifier_token(self.user)
        snapshot = {"cameras": [], "offline_after_seconds": 45}
        with patch("app.windows_alerts.camera_status_snapshot", return_value=snapshot):
            response = self.client.get("/api/camera-alerts/status", headers={"Authorization": "Bearer " + token})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), snapshot)
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_password_changes_and_deactivation_revoke_access(self):
        token, _ = create_notifier_token(self.user)
        headers = {"Authorization": "Bearer " + token}
        self.user.active = False
        self.assertEqual(self.client.get("/api/camera-alerts/status", headers=headers).status_code, 401)
        self.user.active = True
        self.user.must_change_password = True
        self.assertEqual(self.client.get("/api/camera-alerts/status", headers=headers).status_code, 401)
        self.user.must_change_password = False
        self.user.password_hash = "clave-cambiada"
        self.assertEqual(self.client.get("/api/camera-alerts/status", headers=headers).status_code, 401)

    def test_download_requires_browser_session(self):
        token, _ = create_notifier_token(self.user)
        with patch.object(WebAuthMiddleware, "_load_user", return_value=None):
            response = self.client.get("/api/dashboard-data/windows-notifier.zip", headers={"Authorization": "Bearer " + token})
        self.assertEqual(response.status_code, 401)

    def test_download_contains_http_config_and_windows_launcher(self):
        with patch.object(WebAuthMiddleware, "_load_user", return_value=self.user):
            response = self.client.get("/api/dashboard-data/windows-notifier.zip")
        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response.headers["cache-control"])
        self.assertIn("attachment", response.headers["content-disposition"])
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            self.assertEqual(set(archive.namelist()), {"notificador.ps1", "Iniciar_alertas.cmd", "LEEME.txt", "config.json"})
            self.assertTrue(archive.read("notificador.ps1").startswith(b"\xef\xbb\xbf"))
            self.assertIn(b"-STA", archive.read("Iniciar_alertas.cmd"))
            config = json.loads(archive.read("config.json"))
        self.assertEqual(config["server_url"], "http://192.168.100.16:8000")
        self.assertEqual(config["user_id"], 7)
        self.assertEqual(parse_notifier_token(config["token"])["uid"], 7)
        self.assertNotIn("password", config)
        self.assertNotIn(self.user.password_hash, response.content.decode("latin-1"))

    def test_production_does_not_disable_native_http_status(self):
        token, _ = create_notifier_token(self.user)
        with patch.object(settings, "ENVIRONMENT", "production"), patch.object(settings, "API_TOKEN", ""):
            with patch("app.windows_alerts.camera_status_snapshot", return_value={"cameras": []}):
                response = self.client.get("/api/camera-alerts/status", headers={"Authorization": "Bearer " + token})
        self.assertEqual(response.status_code, 200)


if __name__ == "__main__":
    unittest.main()
