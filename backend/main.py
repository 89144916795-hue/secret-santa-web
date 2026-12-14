import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from collections import defaultdict, deque
from datetime import date, datetime, timezone
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.exceptions import HTTPException as StarletteHTTPException
from supabase import Client, create_client


class UTF8JSONResponse(JSONResponse):
    # Явно указываем кодировку, иначе браузер может показать русский текст кракозябрами
    media_type = "application/json; charset=utf-8"


app = FastAPI(title="Secret Santa API", default_response_class=UTF8JSONResponse)

# Можно указать несколько адресов через запятую (например, для локальной проверки)
FRONTEND_ORIGINS = [
    o.strip()
    for o in os.getenv("FRONTEND_ORIGIN", "https://89144916795-hue.github.io").split(",")
    if o.strip()
]

GAME_ID = "b93906c5-b2e7-4fc6-8899-539c1c6ad261"

# 20 символов участников. Порядок = порядок на экране регистрации.
ANIMALS = [
    ("🦊", "Лиса"),
    ("🐻", "Медведь"),
    ("🐼", "Панда"),
    ("🐨", "Коала"),
    ("🐯", "Тигр"),
    ("🦁", "Лев"),
    ("🐰", "Заяц"),
    ("🐱", "Кот"),
    ("🐶", "Собака"),
    ("🐺", "Волк"),
    ("🦌", "Олень"),
    ("🐧", "Пингвин"),
    ("🦉", "Сова"),
    ("🐿️", "Белка"),
    ("🦔", "Ёжик"),
    ("🐸", "Лягушка"),
    ("🐵", "Обезьяна"),
    ("🐮", "Корова"),
    ("🐷", "Поросёнок"),
    ("🐭", "Мышка"),
]
ANIMAL_NAMES = dict(ANIMALS)

ACCESS_CODE_RE = re.compile(r"^\d{4,6}$")
PARTICIPANT_TOKEN_DAYS = 60
ADMIN_TOKEN_HOURS = 12

MAX_NAME = 60
MAX_WISHES = 2000
MAX_URL = 500
MAX_DETAILS = 2000
MAX_MESSAGE = 1000

GAME_FIELDS = (
    "id, title, gift_budget_rub, exchange_date, exchange_details, "
    "gift_wrapping_required, max_participants, registration_open, drawn_at"
)

# Регистрация и жеребьёвка выполняются по одной, чтобы не было гонок
# (на бесплатном Render работает один экземпляр сервера).
game_lock = threading.Lock()

app.add_middleware(
    CORSMiddleware,
    allow_origins=FRONTEND_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


# ---------- Ошибки: всегда JSON в UTF-8 с понятным текстом ----------

@app.exception_handler(StarletteHTTPException)
async def http_error_handler(request: Request, exc: StarletteHTTPException):
    return UTF8JSONResponse({"detail": exc.detail}, status_code=exc.status_code)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(request: Request, exc: RequestValidationError):
    return UTF8JSONResponse(
        {"detail": "Проверьте, что все поля заполнены правильно"},
        status_code=422,
    )


def fail(status: int, message: str):
    raise HTTPException(status_code=status, detail=message)


# ---------- База данных ----------

_db: Optional[Client] = None


def get_supabase() -> Client:
    global _db
    if _db is None:
        url = os.environ["SUPABASE_URL"]
        service_key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        _db = create_client(url, service_key)
    return _db


def load_game(db: Client) -> dict:
    result = db.table("games").select(GAME_FIELDS).eq("id", GAME_ID).limit(1).execute()
    if not result.data:
        fail(404, "Игра не найдена")
    return result.data[0]


def load_participants(db: Client, fields: str = "id, animal_emoji") -> list:
    result = (
        db.table("participants")
        .select(fields)
        .eq("game_id", GAME_ID)
        .order("created_at")
        .execute()
    )
    return result.data or []


def public_game(game: dict, participants_count: int) -> dict:
    return {
        "title": game.get("title"),
        "gift_budget_rub": game.get("gift_budget_rub"),
        "exchange_date": game.get("exchange_date"),
        "exchange_details": game.get("exchange_details"),
        "gift_wrapping_required": game.get("gift_wrapping_required"),
        "max_participants": game.get("max_participants"),
        "registration_open": bool(game.get("registration_open")),
        "drawn": game.get("drawn_at") is not None,
        "drawn_at": game.get("drawn_at"),
        "participants_count": participants_count,
    }


# ---------- Секреты, коды доступа и токены ----------

def app_secret() -> bytes:
    secret = os.getenv("APP_SECRET", "")
    if len(secret) < 16:
        print("CONFIG ERROR: APP_SECRET is missing or too short")
        fail(500, "Сервер не настроен")
    return secret.encode("utf-8")


def hash_access_code(code: str) -> str:
    # HMAC с секретом сервера: в базе лежит только хеш, а не сам код.
    # Важно: если поменять APP_SECRET, старые коды перестанут подходить.
    message = f"{GAME_ID}:access-code:{code}".encode("utf-8")
    return hmac.new(app_secret(), message, hashlib.sha256).hexdigest()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def make_token(payload: dict) -> str:
    body = _b64(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signature = _b64(hmac.new(app_secret(), body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{signature}"


def read_token(token: str) -> Optional[dict]:
    try:
        body, signature = token.split(".", 1)
        expected = _b64(hmac.new(app_secret(), body.encode("ascii"), hashlib.sha256).digest())
        if not hmac.compare_digest(signature, expected):
            return None
        payload = json.loads(_unb64(body))
        if payload.get("exp", 0) < time.time():
            return None
        if payload.get("game") != GAME_ID:
            return None
        return payload
    except Exception:
        return None


def bearer(authorization: Optional[str]) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        fail(401, "Нужно войти")
    return authorization[7:].strip()


def participant_token(participant_id: str) -> str:
    return make_token({
        "role": "participant",
        "pid": participant_id,
        "game": GAME_ID,
        "exp": int(time.time()) + PARTICIPANT_TOKEN_DAYS * 86400,
    })


def current_participant(authorization: Optional[str] = Header(None)) -> dict:
    payload = read_token(bearer(authorization))
    if not payload or payload.get("role") != "participant":
        fail(401, "Нужно войти заново")
    db = get_supabase()
    result = (
        db.table("participants")
        .select("id, animal_emoji, wishes, wishlist_url")
        .eq("id", payload["pid"])
        .eq("game_id", GAME_ID)
        .limit(1)
        .execute()
    )
    if not result.data:
        fail(401, "Нужно войти заново")
    return result.data[0]


def require_admin(authorization: Optional[str] = Header(None)) -> None:
    payload = read_token(bearer(authorization))
    if not payload or payload.get("role") != "admin":
        fail(401, "Нужно войти заново")


# ---------- Защита от подбора кодов ----------

class AttemptLimiter:
    """Ограничивает число неудачных попыток: с одного адреса и в сумме по всем."""

    def __init__(self, per_ip: int, global_limit: int, window_seconds: int):
        self.per_ip = per_ip
        self.global_limit = global_limit
        self.window = window_seconds
        self.by_ip = defaultdict(deque)
        self.all = deque()
        self.lock = threading.Lock()

    def _trim(self, q: deque, now: float):
        while q and q[0] < now - self.window:
            q.popleft()

    def check(self, ip: str):
        now = time.time()
        with self.lock:
            q = self.by_ip[ip]
            self._trim(q, now)
            self._trim(self.all, now)
            if len(q) >= self.per_ip or len(self.all) >= self.global_limit:
                fail(429, "Слишком много попыток. Попробуйте позже")

    def failed(self, ip: str):
        now = time.time()
        with self.lock:
            self.by_ip[ip].append(now)
            self.all.append(now)


code_limiter = AttemptLimiter(per_ip=8, global_limit=30, window_seconds=3600)
admin_limiter = AttemptLimiter(per_ip=8, global_limit=20, window_seconds=3600)


def client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


# ---------- Проверка полей ----------

def clean_text(value: Optional[str], limit: int, field: str, required: bool = False) -> Optional[str]:
    text = (value or "").strip()
    if required and not text:
        fail(400, f"Заполните поле «{field}»")
    if len(text) > limit:
        fail(400, f"Поле «{field}» слишком длинное")
    return text or None


def clean_url(value: Optional[str]) -> Optional[str]:
    url = (value or "").strip()
    if not url:
        return None
    if len(url) > MAX_URL:
        fail(400, "Ссылка слишком длинная")
    if not re.match(r"^https?://\S+$", url, re.IGNORECASE):
        fail(400, "Ссылка должна начинаться с http:// или https://")
    return url


def clean_code(value: Optional[str]) -> str:
    code = (value or "").strip()
    if not ACCESS_CODE_RE.match(code):
        fail(400, "Код доступа — от 4 до 6 цифр")
    return code


def animal_info(emoji: Optional[str]) -> dict:
    return {"animal_emoji": emoji, "animal_name": ANIMAL_NAMES.get(emoji or "", "")}


# ---------- Общедоступные запросы ----------

@app.get("/")
def root():
    return {"service": "secret-santa-api", "status": "ok"}


@app.get("/health")
def health():
    return {"status": "healthy"}


@app.get("/api/db-check")
def db_check():
    try:
        get_supabase().table("games").select("id").limit(1).execute()
        return {"status": "connected", "database": "reachable"}
    except Exception as e:
        print("DB CHECK ERROR:", type(e).__name__, str(e))
        return {"status": "error", "database": "unavailable"}


@app.get("/api/game")
def get_game():
    try:
        db = get_supabase()
        game = load_game(db)
        return public_game(game, len(load_participants(db, "id")))
    except HTTPException:
        raise
    except Exception as e:
        print("GET GAME ERROR:", type(e).__name__, str(e))
        fail(500, "Не удалось загрузить игру")


@app.get("/api/participants")
def get_participants():
    # Только символы, без имён и идентификаторов
    try:
        rows = load_participants(get_supabase(), "animal_emoji")
        return {
            "participants": [{"animal_emoji": r["animal_emoji"]} for r in rows],
            "count": len(rows),
        }
    except Exception as e:
        print("GET PARTICIPANTS ERROR:", type(e).__name__, str(e))
        fail(500, "Не удалось загрузить участников")


@app.get("/api/animals")
def get_animals():
    try:
        taken = {r["animal_emoji"] for r in load_participants(get_supabase(), "animal_emoji")}
        return {
            "animals": [
                {"emoji": emoji, "name": name, "taken": emoji in taken}
                for emoji, name in ANIMALS
            ]
        }
    except Exception as e:
        print("GET ANIMALS ERROR:", type(e).__name__, str(e))
        fail(500, "Не удалось загрузить символы")


# ---------- Регистрация и вход участника ----------

class RegisterBody(BaseModel):
    name: Optional[str] = None
    animal_emoji: Optional[str] = None
    wishes: Optional[str] = None
    wishlist_url: Optional[str] = None
    access_code: Optional[str] = None


@app.post("/api/register")
def register(body: RegisterBody, request: Request):
    ip = client_ip(request)
    code_limiter.check(ip)

    name = clean_text(body.name, MAX_NAME, "Имя", required=True)
    emoji = (body.animal_emoji or "").strip()
    if emoji not in ANIMAL_NAMES:
        fail(400, "Выберите символ")
    wishes = clean_text(body.wishes, MAX_WISHES, "Пожелания", required=True)
    wishlist_url = clean_url(body.wishlist_url)
    code = clean_code(body.access_code)
    code_hash = hash_access_code(code)

    db = get_supabase()
    with game_lock:
        game = load_game(db)
        drawn = game.get("drawn_at") is not None
        # После жеребьёвки регистрация открыта, только если организатор пустил опоздавшего
        if not game.get("registration_open"):
            fail(409, "Жеребьёвка уже проведена, регистрация закрыта" if drawn else "Регистрация закрыта")

        rows = load_participants(db, "id, animal_emoji, access_code_hash")
        if len(rows) >= (game.get("max_participants") or 20):
            fail(409, "Все места уже заняты")
        if any(r["animal_emoji"] == emoji for r in rows):
            fail(409, "Этот символ уже занят. Выберите другой")
        if any(r.get("access_code_hash") == code_hash for r in rows):
            # Считаем как неудачную попытку, чтобы нельзя было подбирать чужие коды
            code_limiter.failed(ip)
            fail(409, "Этот код уже занят. Придумайте другой")

        try:
            result = db.table("participants").insert({
                "game_id": GAME_ID,
                "name": name,
                "animal_emoji": emoji,
                "wishes": wishes,
                "wishlist_url": wishlist_url,
                "access_code_hash": code_hash,
            }).execute()
        except Exception as e:
            print("REGISTER ERROR:", type(e).__name__, str(e))
            fail(500, "Не удалось зарегистрироваться. Попробуйте ещё раз")

        participant_id = result.data[0]["id"]

        if drawn:
            try:
                add_to_circle(db, participant_id)
            except Exception as e:
                print("LATE JOIN ERROR:", type(e).__name__, str(e))
                db.table("participants").delete().eq("id", participant_id).execute()
                fail(500, "Не удалось зарегистрироваться. Попробуйте ещё раз")

    return {"token": participant_token(participant_id), **animal_info(emoji)}


def add_to_circle(db: Client, new_id: str) -> None:
    """Встраивает опоздавшего в круг: пара «A дарит B» становится
    «A дарит новичку, новичок дарит B». Меняется получатель только у A."""
    pairs = (
        db.table("assignments").select("id, giver_id, recipient_id")
        .eq("game_id", GAME_ID).execute()
    ).data or []
    if not pairs:
        raise RuntimeError("no assignments")

    # По возможности выбираем пару, которая ещё не переписывалась
    messages = (
        db.table("messages").select("sender_id, recipient_id")
        .eq("game_id", GAME_ID).execute()
    ).data or []
    talked = {frozenset((m["sender_id"], m["recipient_id"])) for m in messages}
    quiet = [p for p in pairs if frozenset((p["giver_id"], p["recipient_id"])) not in talked]
    pair = secrets.SystemRandom().choice(quiet or pairs)

    db.table("assignments").update({"recipient_id": new_id}).eq("id", pair["id"]).execute()
    try:
        db.table("assignments").insert({
            "game_id": GAME_ID,
            "giver_id": new_id,
            "recipient_id": pair["recipient_id"],
        }).execute()
    except Exception:
        db.table("assignments").update({"recipient_id": pair["recipient_id"]}).eq("id", pair["id"]).execute()
        raise

    # Место для опоздавшего одно — сразу закрываем
    db.table("games").update({"registration_open": False}).eq("id", GAME_ID).execute()


class LoginBody(BaseModel):
    access_code: Optional[str] = None


@app.post("/api/login")
def login(body: LoginBody, request: Request):
    ip = client_ip(request)
    code_limiter.check(ip)
    code = (body.access_code or "").strip()
    if not ACCESS_CODE_RE.match(code):
        code_limiter.failed(ip)
        fail(401, "Код не подошёл")

    result = (
        get_supabase().table("participants")
        .select("id, animal_emoji")
        .eq("game_id", GAME_ID)
        .eq("access_code_hash", hash_access_code(code))
        .limit(1)
        .execute()
    )
    if not result.data:
        code_limiter.failed(ip)
        fail(401, "Код не подошёл")

    row = result.data[0]
    return {"token": participant_token(row["id"]), **animal_info(row["animal_emoji"])}


# ---------- Личный кабинет ----------

def find_assignment(db: Client, column: str, participant_id: str) -> Optional[dict]:
    result = (
        db.table("assignments")
        .select("giver_id, recipient_id")
        .eq("game_id", GAME_ID)
        .eq(column, participant_id)
        .limit(1)
        .execute()
    )
    return result.data[0] if result.data else None


@app.get("/api/me")
def get_me(me: dict = Depends(current_participant)):
    db = get_supabase()
    game = load_game(db)
    participants_count = len(load_participants(db, "id"))

    recipient = None
    if game.get("drawn_at") is not None:
        pair = find_assignment(db, "giver_id", me["id"])
        if pair:
            r = (
                db.table("participants")
                .select("animal_emoji, wishes, wishlist_url")
                .eq("id", pair["recipient_id"])
                .limit(1)
                .execute()
            )
            if r.data:
                row = r.data[0]
                recipient = {
                    **animal_info(row["animal_emoji"]),
                    "wishes": row.get("wishes"),
                    "wishlist_url": row.get("wishlist_url"),
                }

    return {
        **animal_info(me["animal_emoji"]),
        "wishes": me.get("wishes"),
        "wishlist_url": me.get("wishlist_url"),
        "game": public_game(game, participants_count),
        "recipient": recipient,
    }


class WishesBody(BaseModel):
    wishes: Optional[str] = None
    wishlist_url: Optional[str] = None


@app.patch("/api/me")
def update_me(body: WishesBody, me: dict = Depends(current_participant)):
    wishes = clean_text(body.wishes, MAX_WISHES, "Пожелания", required=True)
    wishlist_url = clean_url(body.wishlist_url)

    db = get_supabase()
    if load_game(db).get("drawn_at") is not None:
        fail(409, "После жеребьёвки пожелания менять нельзя")

    db.table("participants").update({
        "wishes": wishes,
        "wishlist_url": wishlist_url,
    }).eq("id", me["id"]).eq("game_id", GAME_ID).execute()

    return {"wishes": wishes, "wishlist_url": wishlist_url}


# ---------- Анонимный чат ----------
# Две переписки у каждого участника:
#   "recipient" — я пишу своему получателю (он не знает, кто я);
#   "santa"     — мой Тайный Санта пишет мне (я не знаю, кто он).
# Жеребьёвка строится одним кругом, поэтому получатель и Санта — всегда разные люди.

def chat_partners(db: Client, me_id: str) -> dict:
    if load_game(db).get("drawn_at") is None:
        fail(409, "Чат откроется после жеребьёвки")
    as_giver = find_assignment(db, "giver_id", me_id)
    as_recipient = find_assignment(db, "recipient_id", me_id)
    if not as_giver or not as_recipient:
        fail(409, "Чат пока недоступен")
    return {"recipient": as_giver["recipient_id"], "santa": as_recipient["giver_id"]}


def message_view(row: dict, me_id: str) -> dict:
    return {
        "id": row["id"],
        "text": row["message_text"],
        "created_at": row["created_at"],
        "reply_to_id": row.get("reply_to_id"),
        "mine": row["sender_id"] == me_id,
    }


def thread_of(row: dict, me_id: str, partners: dict) -> Optional[str]:
    other = row["recipient_id"] if row["sender_id"] == me_id else row["sender_id"]
    for thread, partner_id in partners.items():
        if other == partner_id:
            return thread
    return None


@app.get("/api/chat")
def get_chat(me: dict = Depends(current_participant)):
    db = get_supabase()
    partners = chat_partners(db, me["id"])
    result = (
        db.table("messages")
        .select("id, sender_id, recipient_id, reply_to_id, message_text, created_at")
        .eq("game_id", GAME_ID)
        .or_(f"sender_id.eq.{me['id']},recipient_id.eq.{me['id']}")
        .order("created_at")
        .execute()
    )
    threads = {"recipient": [], "santa": []}
    for row in result.data or []:
        thread = thread_of(row, me["id"], partners)
        if thread:
            threads[thread].append(message_view(row, me["id"]))

    recipient_emoji = (
        db.table("participants").select("animal_emoji")
        .eq("id", partners["recipient"]).limit(1).execute()
    ).data[0]["animal_emoji"]

    return {"recipient": animal_info(recipient_emoji), "threads": threads}


class MessageBody(BaseModel):
    thread: Optional[str] = None
    text: Optional[str] = None
    reply_to_id: Optional[str] = None


@app.post("/api/chat")
def send_message(body: MessageBody, me: dict = Depends(current_participant)):
    if body.thread not in ("recipient", "santa"):
        fail(400, "Неизвестная переписка")
    text = clean_text(body.text, MAX_MESSAGE, "Сообщение", required=True)

    db = get_supabase()
    partners = chat_partners(db, me["id"])
    partner_id = partners[body.thread]

    reply_to_id = (body.reply_to_id or "").strip() or None
    if reply_to_id:
        original = (
            db.table("messages")
            .select("id, sender_id, recipient_id")
            .eq("id", reply_to_id)
            .eq("game_id", GAME_ID)
            .limit(1)
            .execute()
        )
        if not original.data or thread_of(original.data[0], me["id"], partners) != body.thread:
            fail(400, "Сообщение для ответа не найдено")
        row = original.data[0]
        if me["id"] not in (row["sender_id"], row["recipient_id"]):
            fail(400, "Сообщение для ответа не найдено")

    result = db.table("messages").insert({
        "game_id": GAME_ID,
        "sender_id": me["id"],
        "recipient_id": partner_id,
        "reply_to_id": reply_to_id,
        "message_text": text,
    }).execute()
    return {"message": message_view(result.data[0], me["id"])}


# ---------- Панель организатора ----------

class AdminLoginBody(BaseModel):
    password: Optional[str] = None


@app.post("/api/admin/login")
def admin_login(body: AdminLoginBody, request: Request):
    ip = client_ip(request)
    admin_limiter.check(ip)
    expected = os.getenv("ADMIN_PASSWORD", "")
    if len(expected) < 8:
        print("CONFIG ERROR: ADMIN_PASSWORD is missing or shorter than 8 characters")
        fail(500, "Сервер не настроен")
    given = (body.password or "").encode("utf-8")
    if not hmac.compare_digest(given, expected.encode("utf-8")):
        admin_limiter.failed(ip)
        fail(401, "Неверный пароль")
    token = make_token({
        "role": "admin",
        "game": GAME_ID,
        "exp": int(time.time()) + ADMIN_TOKEN_HOURS * 3600,
    })
    return {"token": token}


def admin_status(db: Client) -> dict:
    game = load_game(db)
    rows = load_participants(db, "animal_emoji")
    return {
        "game": public_game(game, len(rows)),
        # Организатор видит только символы — без имён и без пар
        "participants": [animal_info(r["animal_emoji"]) for r in rows],
    }


@app.get("/api/admin/status")
def get_admin_status(_: None = Depends(require_admin)):
    return admin_status(get_supabase())


class GameSettingsBody(BaseModel):
    gift_budget_rub: Optional[int] = None
    exchange_date: Optional[str] = None
    exchange_details: Optional[str] = None
    gift_wrapping_required: Optional[bool] = None
    max_participants: Optional[int] = None
    registration_open: Optional[bool] = None


@app.patch("/api/admin/game")
def update_game(body: GameSettingsBody, _: None = Depends(require_admin)):
    db = get_supabase()
    sent = body.model_dump(exclude_unset=True)
    changes = {}

    with game_lock:
        game = load_game(db)
        drawn = game.get("drawn_at") is not None

        if "gift_budget_rub" in sent:
            budget = sent["gift_budget_rub"]
            if budget is None or not 0 < budget <= 1_000_000:
                fail(400, "Проверьте бюджет")
            changes["gift_budget_rub"] = budget

        if "exchange_date" in sent:
            try:
                changes["exchange_date"] = date.fromisoformat((sent["exchange_date"] or "").strip()).isoformat()
            except ValueError:
                fail(400, "Проверьте дату")

        if "exchange_details" in sent:
            changes["exchange_details"] = clean_text(sent["exchange_details"], MAX_DETAILS, "Место и условия")

        if "gift_wrapping_required" in sent and sent["gift_wrapping_required"] is not None:
            changes["gift_wrapping_required"] = bool(sent["gift_wrapping_required"])

        if "max_participants" in sent:
            limit = sent["max_participants"]
            count = len(load_participants(db, "id"))
            if limit is None or not 3 <= limit <= 20:
                fail(400, "Лимит участников — от 3 до 20")
            if limit < count:
                fail(400, f"Уже зарегистрировано {count}, лимит не может быть меньше")
            if drawn and limit != game.get("max_participants"):
                fail(409, "После жеребьёвки лимит менять нельзя")
            changes["max_participants"] = limit

        if "registration_open" in sent and sent["registration_open"] is not None:
            if drawn and sent["registration_open"]:
                fail(409, "После жеребьёвки регистрацию открыть нельзя")
            changes["registration_open"] = bool(sent["registration_open"])

        if changes:
            db.table("games").update(changes).eq("id", GAME_ID).execute()

    return admin_status(db)


class LateJoinBody(BaseModel):
    open: Optional[bool] = None


@app.post("/api/admin/late-join")
def late_join(body: LateJoinBody, _: None = Depends(require_admin)):
    """После жеребьёвки: открыть или закрыть регистрацию для одного опоздавшего."""
    if body.open is None:
        fail(400, "Нужно указать действие")

    db = get_supabase()
    with game_lock:
        game = load_game(db)
        if game.get("drawn_at") is None:
            fail(409, "Жеребьёвка ещё не проведена — используйте обычную регистрацию")
        if body.open and len(load_participants(db, "id")) >= (game.get("max_participants") or 20):
            fail(409, "Все места уже заняты")
        db.table("games").update({"registration_open": bool(body.open)}).eq("id", GAME_ID).execute()

    return admin_status(db)


class DrawBody(BaseModel):
    confirm: Optional[bool] = None


@app.post("/api/admin/draw")
def run_draw(body: DrawBody, _: None = Depends(require_admin)):
    if body.confirm is not True:
        fail(400, "Нужно подтверждение")

    db = get_supabase()
    with game_lock:
        game = load_game(db)
        if game.get("drawn_at") is not None:
            fail(409, "Жеребьёвка уже проведена")

        existing = db.table("assignments").select("id").eq("game_id", GAME_ID).limit(1).execute()
        if existing.data:
            fail(409, "Жеребьёвка уже проведена")

        ids = [r["id"] for r in load_participants(db, "id")]
        if len(ids) < 3:
            fail(409, "Для жеребьёвки нужно минимум 3 участника")

        # Сначала отмечаем игру как разыгранную — только если она ещё не разыграна.
        # Это защищает от повторного запуска.
        now = datetime.now(timezone.utc).isoformat()
        marked = (
            db.table("games")
            .update({"drawn_at": now, "registration_open": False})
            .eq("id", GAME_ID)
            .is_("drawn_at", "null")
            .execute()
        )
        if not marked.data:
            fail(409, "Жеребьёвка уже проведена")

        # Один общий круг: каждый дарит следующему. Никто не дарит себе,
        # и при 3+ участниках не бывает пар «друг другу».
        secrets.SystemRandom().shuffle(ids)
        pairs = [
            {"game_id": GAME_ID, "giver_id": ids[i], "recipient_id": ids[(i + 1) % len(ids)]}
            for i in range(len(ids))
        ]
        try:
            db.table("assignments").insert(pairs).execute()
        except Exception as e:
            print("DRAW ERROR:", type(e).__name__, str(e))
            db.table("assignments").delete().eq("game_id", GAME_ID).execute()
            db.table("games").update({
                "drawn_at": None,
                "registration_open": game.get("registration_open"),
            }).eq("id", GAME_ID).execute()
            fail(500, "Не удалось провести жеребьёвку. Попробуйте ещё раз")

    return admin_status(db)
