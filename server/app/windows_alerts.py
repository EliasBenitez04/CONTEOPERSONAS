"""Descarga del notificador Windows y acceso limitado al estado de camaras."""
import base64
import hashlib
import hmac
import io
import json
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from app.config import settings
from app.dashboard import camera_status_snapshot
from app.database import get_database
from app.models import User


router = APIRouter()
bearer = HTTPBearer(auto_error=False)
NOTIFIER_DIR = Path(__file__).resolve().parent / "notifier"
TOKEN_SECONDS = 30 * 24 * 60 * 60
SIGNING_CONTEXT = b"camera-alerts/status/v1:"


def _encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _decode(value):
    return base64.urlsafe_b64decode((value + "=" * (-len(value) % 4)).encode("ascii"))


def _signature(body):
    return hmac.new(
        settings.SESSION_SECRET.encode("utf-8"),
        SIGNING_CONTEXT + body.encode("ascii"), hashlib.sha256
    ).digest()


def _password_stamp(user):
    return hashlib.sha256(user.password_hash.encode("utf-8")).hexdigest()


def create_notifier_token(user):
    expires = int(time.time()) + TOKEN_SECONDS
    body = _encode(json.dumps({
        "uid": user.id, "exp": expires, "scope": "camera-status",
        "pwd": _password_stamp(user)
    }, separators=(",", ":")).encode("utf-8"))
    return f"{body}.{_encode(_signature(body))}", expires


def parse_notifier_token(token):
    if not token or len(token) > 2048:
        return None
    try:
        body, signature = token.split(".", 1)
        if not hmac.compare_digest(_signature(body), _decode(signature)):
            return None
        payload = json.loads(_decode(body))
        if (
            payload.get("scope") != "camera-status"
            or type(payload.get("uid")) is not int
            or payload["uid"] <= 0
            or type(payload.get("exp")) is not int
            or payload["exp"] <= int(time.time())
            or not isinstance(payload.get("pwd"), str)
            or len(payload["pwd"]) != 64
            or not payload["pwd"].isascii()
        ):
            return None
        return payload
    except (ValueError, TypeError, KeyError, AttributeError):
        return None


def notifier_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    database: Session = Depends(get_database)
):
    payload = parse_notifier_token(credentials.credentials) if credentials else None
    user = database.get(User, payload["uid"]) if payload else None
    if (
        user is None or not user.active or user.must_change_password
        or not hmac.compare_digest(payload["pwd"], _password_stamp(user))
    ):
        raise HTTPException(
            status_code=401,
            detail="Autorizacion del notificador vencida o invalida. Descarguelo nuevamente desde el Dashboard.",
            headers={"WWW-Authenticate": "Bearer"}
        )
    return user


@router.get("/api/camera-alerts/status")
def native_camera_status(
    user=Depends(notifier_user),
    database: Session = Depends(get_database)
):
    return JSONResponse(
        content=camera_status_snapshot(database),
        headers={"Cache-Control": "no-store"}
    )


@router.get("/api/dashboard-data/windows-notifier.zip")
def download_windows_notifier(request: Request):
    # El prefijo /api/dashboard-data exige la sesion web y el cambio de clave.
    user = request.state.user
    token, expires = create_notifier_token(user)
    config = {
        "server_url": str(request.base_url).rstrip("/"),
        "token": token,
        "user_id": user.id,
        "expires_at": datetime.fromtimestamp(expires, timezone.utc).isoformat()
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        # BOM para que Windows PowerShell 5.1 interprete correctamente el espanol.
        script = (NOTIFIER_DIR / "notificador.ps1").read_text(encoding="utf-8")
        archive.writestr("notificador.ps1", script.encode("utf-8-sig"))
        for name in ("Iniciar_alertas.cmd", "LEEME.txt"):
            content = (NOTIFIER_DIR / name).read_bytes()
            if name.endswith(".cmd"):
                content = content.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            archive.writestr(name, content)
        archive.writestr("config.json", json.dumps(config, ensure_ascii=False, indent=2))
    return Response(
        content=buffer.getvalue(), media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="Notificador_Camaras_Windows.zip"',
            "Cache-Control": "no-store, private", "Pragma": "no-cache"
        }
    )
