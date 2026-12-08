import base64
import importlib

import pytest
from fastapi.testclient import TestClient


def _load_app(monkeypatch, tmp_path, **env):
    """Reload config and main with the given environment so module-level settings apply."""
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "data"))
    for key in ("APP_PASSWORD", "APP_USERNAME", "FRONTEND_DIST", "CORS_ORIGINS"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    from app import config, main
    importlib.reload(config)
    return importlib.reload(main).app, config


@pytest.fixture(autouse=True)
def _restore_modules():
    yield
    # Put the default settings back for the rest of the test session.
    from app import config, main
    importlib.reload(config)
    importlib.reload(main)


def _basic(user, password):
    return {"Authorization": "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()}


def test_data_dir_holds_uploads_exports_and_db(monkeypatch, tmp_path):
    _, config = _load_app(monkeypatch, tmp_path)
    data = (tmp_path / "data").resolve()
    assert config.UPLOAD_DIR == data / "uploads" and config.UPLOAD_DIR.is_dir()
    assert config.EXPORT_DIR == data / "exports" and config.EXPORT_DIR.is_dir()
    assert config.DB_PATH == data / "app_data.db"
    assert config.COLUMN_DEFINITIONS_PATH == data / "column_definitions.json"


def test_no_password_means_open_access(monkeypatch, tmp_path):
    app, _ = _load_app(monkeypatch, tmp_path, FRONTEND_DIST=str(tmp_path / "missing"))
    client = TestClient(app)
    assert client.get("/").status_code == 200


def test_password_gate(monkeypatch, tmp_path):
    app, _ = _load_app(monkeypatch, tmp_path, APP_PASSWORD="s3cret", FRONTEND_DIST=str(tmp_path / "missing"))
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    denied = client.get("/")
    assert denied.status_code == 401
    assert denied.headers["www-authenticate"].startswith("Basic")
    assert client.get("/", headers=_basic("admin", "wrong")).status_code == 401
    assert client.get("/", headers=_basic("admin", "s3cret")).status_code == 200


def test_serves_built_frontend_with_spa_fallback(monkeypatch, tmp_path):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html>app</html>")
    (dist / "assets" / "main.js").write_text("console.log(1)")
    (tmp_path / "secret.txt").write_text("nope")
    app, _ = _load_app(monkeypatch, tmp_path, FRONTEND_DIST=str(dist))
    client = TestClient(app)

    assert client.get("/").text == "<html>app</html>"
    assert client.get("/compare").text == "<html>app</html>"
    assert client.get("/assets/main.js").text == "console.log(1)"
    assert "nope" not in client.get("/../secret.txt").text
    assert client.get("/api/does-not-exist").status_code == 404
    assert client.get("/health").json() == {"status": "healthy"}
