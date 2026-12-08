"""
Application configuration
"""
import json as _json
import os
from pathlib import Path

# Base directory (backend/)
BASE_DIR = Path(__file__).resolve().parent.parent

# Where uploads, exports, the SQLite database and edited column definitions live.
# Defaults to backend/ for local use; on a host such as Render point DATA_DIR at a
# persistent disk (e.g. /var/data) so data survives restarts and deploys.
_data_dir_env = os.getenv("DATA_DIR", "").strip()
DATA_DIR = Path(_data_dir_env).resolve() if _data_dir_env else BASE_DIR
DATA_DIR.mkdir(parents=True, exist_ok=True)

# Upload directory for uploaded payroll files
UPLOAD_DIR = DATA_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

# Export directory for generated files
EXPORT_DIR = DATA_DIR / "exports"
EXPORT_DIR.mkdir(exist_ok=True)

# SQLite database for templates, jobs and reconciliation runs
DB_PATH = DATA_DIR / "app_data.db"

# Column definitions: the copy shipped with the code is the default. With DATA_DIR set,
# edits are saved on the data disk instead, so a redeploy does not discard them.
DEFAULT_COLUMN_DEFINITIONS_PATH = BASE_DIR / "app" / "column_definitions.json"
COLUMN_DEFINITIONS_PATH = (
    DATA_DIR / "column_definitions.json" if _data_dir_env else DEFAULT_COLUMN_DEFINITIONS_PATH
)

# Browser origins allowed to call the API from another domain (comma-separated).
# Not needed when the API serves the built frontend itself, as it does on Render.
CORS_ORIGINS = [
    origin.strip()
    for origin in os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:5173").split(",")
    if origin.strip()
]

# Optional sign-in for a hosted copy. When APP_PASSWORD is set, every request except
# /health must carry these credentials (the browser shows its own sign-in prompt).
APP_USERNAME = os.getenv("APP_USERNAME", "admin").strip() or "admin"
APP_PASSWORD = os.getenv("APP_PASSWORD", "")

# Built React app (frontend/dist). Served by the API when it exists.
FRONTEND_DIST = Path(os.getenv("FRONTEND_DIST", str(BASE_DIR.parent / "frontend" / "dist"))).resolve()

# Maximum file size (50MB)
MAX_FILE_SIZE = 50 * 1024 * 1024

# Allowed file extensions
ALLOWED_EXTENSIONS = {'.csv', '.xlsx', '.xls'}

# CSV encodings to try
CSV_ENCODINGS = ['utf-8', 'latin-1', 'cp1252', 'iso-8859-1']

# ── Statutory contribution rates (override via environment variables) ──────────
# Storing rates here means tax-rule changes only require a config update,
# not a code change.  Rates are Ghana 2024 defaults.
SSF_EMPLOYEE_RATE    = float(os.getenv("SSF_EMPLOYEE_RATE",    "0.055"))  # 5.5%
SSF_EMPLOYER_RATE    = float(os.getenv("SSF_EMPLOYER_RATE",    "0.130"))  # 13.0%
SSNIT_TIER1_RATE     = float(os.getenv("SSNIT_TIER1_RATE",     "0.135"))  # 13.5% employer
SSNIT_TIER2_MOP_RATE = float(os.getenv("SSNIT_TIER2_MOP_RATE", "0.050"))  # 5.0% employer (MOP)
PF_EMPLOYEE_RATE     = float(os.getenv("PF_EMPLOYEE_RATE",     "0.050"))  # 5.0%
PF_EMPLOYER_RATE     = float(os.getenv("PF_EMPLOYER_RATE",     "0.075"))  # 7.5%
ICU_PMSU_RATE        = float(os.getenv("ICU_PMSU_RATE",        "0.030"))  # 3.0%

# ── Monthly PAYE bands (GRA 2024) ──────────────────────────────────────────────
# Stored as plain dicts so they are JSON-serialisable and can be swapped out via
# the PAYE_BANDS_JSON env var when GRA revises the bands.
# "to": null means the band extends to infinity.
_PAYE_BANDS_DEFAULT = [
    {"from": 0.0,    "to": 490.0,  "rate": 0.000, "label": "0% on first GHS 490"},
    {"from": 490.0,  "to": 730.0,  "rate": 0.050, "label": "5% on next GHS 240"},
    {"from": 730.0,  "to": 1160.0, "rate": 0.100, "label": "10% on next GHS 430"},
    {"from": 1160.0, "to": 1660.0, "rate": 0.175, "label": "17.5% on next GHS 500"},
    {"from": 1660.0, "to": 5000.0, "rate": 0.250, "label": "25% on next GHS 3,340"},
    {"from": 5000.0, "to": None,   "rate": 0.300, "label": "30% on income above GHS 5,000"},
]

_paye_env = os.getenv("PAYE_BANDS_JSON")
PAYE_BANDS_MONTHLY: list = _json.loads(_paye_env) if _paye_env else _PAYE_BANDS_DEFAULT
