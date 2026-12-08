"""
Payroll Data Cleaning Application - FastAPI Backend
"""
import base64
import secrets

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from app.config import APP_PASSWORD, APP_USERNAME, CORS_ORIGINS, FRONTEND_DIST
from app.routers import upload, cleaning, comparison, export, jobs, reconciliation, column_definitions
from app.services.file_service import FileService

app = FastAPI(
    title="Payroll Data Cleaning API",
    description="API for cleaning, processing, and comparing payroll data",
    version="1.0.0"
)

# CORS middleware for React frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _credentials_ok(header: str) -> bool:
    scheme, _, encoded = header.partition(" ")
    if scheme.lower() != "basic" or not encoded:
        return False
    try:
        username, _, password = base64.b64decode(encoded).decode("utf-8").partition(":")
    except (ValueError, UnicodeDecodeError):
        return False
    # Compare as bytes (compare_digest rejects non-ASCII str) and check both, always.
    user_ok = secrets.compare_digest(username.encode("utf-8"), APP_USERNAME.encode("utf-8"))
    password_ok = secrets.compare_digest(password.encode("utf-8"), APP_PASSWORD.encode("utf-8"))
    return user_ok and password_ok


@app.middleware("http")
async def require_password(request: Request, call_next):
    """Ask for a username and password when APP_PASSWORD is set (off for local use)."""
    if (
        not APP_PASSWORD
        or request.url.path == "/health"
        or request.method == "OPTIONS"
        or _credentials_ok(request.headers.get("authorization", ""))
    ):
        return await call_next(request)
    return Response(
        "Sign in required",
        status_code=401,
        headers={"WWW-Authenticate": 'Basic realm="Payroll Data Cleaner", charset="UTF-8"'},
    )


@app.on_event("startup")
async def restore_uploaded_files():
    FileService.load_persisted_files()


# Include routers
app.include_router(upload.router, prefix="/api/upload", tags=["Upload"])
app.include_router(cleaning.router, prefix="/api/cleaning", tags=["Data Cleaning"])
app.include_router(comparison.router, prefix="/api/comparison", tags=["Comparison"])
app.include_router(export.router, prefix="/api/export", tags=["Export"])
app.include_router(jobs.router, prefix="/api/jobs", tags=["Jobs"])
app.include_router(reconciliation.router, prefix="/api/reconciliation", tags=["Reconciliation"])
app.include_router(column_definitions.router, prefix="/api/column-definitions", tags=["Column Definitions"])


@app.get("/health")
async def health_check():
    return {"status": "healthy"}


_FRONTEND_INDEX = FRONTEND_DIST / "index.html"

if _FRONTEND_INDEX.is_file():
    # Serve the built React app from the same origin as the API, so the frontend's
    # relative /api calls work with no extra configuration.
    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_frontend(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        candidate = (FRONTEND_DIST / full_path).resolve()
        if full_path and candidate.is_file() and candidate.is_relative_to(FRONTEND_DIST):
            return FileResponse(candidate)
        # Any other path is a client-side route (e.g. /compare): let React Router handle it.
        return FileResponse(_FRONTEND_INDEX)
else:
    @app.get("/")
    async def root():
        return {
            "message": "Payroll Data Cleaning API",
            "version": "1.0.0",
            "docs": "/docs"
        }
