import os
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from supabase import create_client, Client

app = FastAPI(title="Secret Santa API")

# Frontend is hosted on GitHub Pages. Keep this origin exact.
FRONTEND_ORIGIN = os.getenv(
    "FRONTEND_ORIGIN",
    "https://89144916795-hue.github.io"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[FRONTEND_ORIGIN],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)

def get_supabase() -> Client:
    url = os.environ["SUPABASE_URL"]
    service_key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    return create_client(url, service_key)

@app.get("/")
def root():
    return {"service": "secret-santa-api", "status": "ok"}

@app.get("/health")
def health():
    return {"status": "healthy"}

@app.get("/api/db-check")
def db_check():
    """Temporary setup check; remove after confirming deployment."""
    try:
        db = get_supabase()
        result = db.table("games").select("id").limit(1).execute()
        return {"status": "connected", "database": "reachable"}
    except Exception:
        # Do not expose credentials or internal exception details.
        return {"status": "error", "database": "unavailable"}
