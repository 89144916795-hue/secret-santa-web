import os
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from supabase import create_client, Client


class UTF8JSONResponse(JSONResponse):
    # Явно указываем кодировку, иначе браузер может показать русский текст кракозябрами
    media_type = "application/json; charset=utf-8"


app = FastAPI(title="Secret Santa API", default_response_class=UTF8JSONResponse)

FRONTEND_ORIGIN = os.getenv(
    "FRONTEND_ORIGIN",
    "https://89144916795-hue.github.io"
)

GAME_ID = "b93906c5-b2e7-4fc6-8899-539c1c6ad261"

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
    return {
        "service": "secret-santa-api",
        "status": "ok"
    }


@app.get("/health")
def health():
    return {"status": "healthy"}


@app.get("/api/db-check")
def db_check():
    try:
        db = get_supabase()
        db.table("games").select("id").limit(1).execute()

        return {
            "status": "connected",
            "database": "reachable"
        }

    except Exception as e:
        print("DB CHECK ERROR:", type(e).__name__, str(e))

        return {
            "status": "error",
            "database": "unavailable"
        }


@app.get("/api/game")
def get_game():
    try:
        db = get_supabase()

        result = (
            db.table("games")
            .select(
                "id, title, gift_budget_rub, exchange_date, "
                "exchange_details, gift_wrapping_required, "
                "max_participants, registration_open, drawn_at"
            )
            .eq("id", GAME_ID)
            .limit(1)
            .execute()
        )

        if not result.data:
            raise HTTPException(
                status_code=404,
                detail="Game not found"
            )

        return result.data[0]

    except HTTPException:
        raise

    except Exception as e:
        print("GET GAME ERROR:", type(e).__name__, str(e))

        raise HTTPException(
            status_code=500,
            detail="Could not load game"
        )


@app.get("/api/participants")
def get_participants():
    try:
        db = get_supabase()

        result = (
            db.table("participants")
            .select("id, animal_emoji")
            .eq("game_id", GAME_ID)
            .execute()
        )

        return {
            "participants": result.data,
            "count": len(result.data)
        }

    except Exception as e:
        print("GET PARTICIPANTS ERROR:", type(e).__name__, str(e))

        raise HTTPException(
            status_code=500,
            detail="Could not load participants"
        )
