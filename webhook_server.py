import os
import traceback

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from telegram import Update

from telegram_bot import (
    BOT_TOKEN,
    PYTHON_TELEGRAM_BOT_WEBHOOK,
    TELEGRAM_USE_POLLER,
    WEBHOOK_PATH,
    WEBHOOK_SECRET,
    build_application,
)

app = FastAPI(title="Koombo Telegram Webhook")
application = None


def webhook_url():
    configured_url = os.getenv("TELEGRAM_WEBHOOK_URL", "").strip()
    if configured_url:
        return configured_url

    base_url = os.getenv("WEBHOOK_BASE_URL", "").strip().rstrip("/")
    return f"{base_url}{WEBHOOK_PATH}" if base_url else ""


@app.on_event("startup")
async def on_startup():
    global application

    if not BOT_TOKEN:
        raise RuntimeError("BOT_TOKEN is missing. Configure BOT_TOKEN or TELEGRAM_BOT_TOKEN.")
    if not PYTHON_TELEGRAM_BOT_WEBHOOK or TELEGRAM_USE_POLLER:
        raise RuntimeError("Python webhook requires PYTHON_TELEGRAM_BOT_WEBHOOK=true and TELEGRAM_USE_POLLER=false.")

    application = build_application()
    await application.initialize()
    await application.start()

    target_url = webhook_url()
    if not target_url:
        raise RuntimeError("TELEGRAM_WEBHOOK_URL or WEBHOOK_BASE_URL is required to receive Telegram updates.")
    if not WEBHOOK_SECRET:
        raise RuntimeError("TELEGRAM_WEBHOOK_SECRET is required in Python webhook mode.")

    await application.bot.set_webhook(
        url=target_url,
        secret_token=WEBHOOK_SECRET or None,
    )
    print(f"[telegram_webhook] active at {target_url}")


@app.on_event("shutdown")
async def on_shutdown():
    if application is not None:
        await application.stop()
        await application.shutdown()


@app.get("/")
async def health_check():
    return {"ok": True, "service": "koombo-telegram-webhook", "running": application is not None}


@app.get("/debug/health")
async def debug_health():
    return {"ok": True, "route": WEBHOOK_PATH, "running": application is not None}


@app.post("/api/telegram/webhook")
async def telegram_webhook(request: Request):
    if application is None:
        return JSONResponse({"ok": False, "error": "Telegram application is not running"}, status_code=503)

    expected_secret = WEBHOOK_SECRET.strip()
    supplied_secret = request.headers.get("x-telegram-bot-api-secret-token", "").strip()
    if not expected_secret:
        return JSONResponse({"ok": False, "error": "webhook secret is not configured"}, status_code=503)
    if supplied_secret != expected_secret:
        return JSONResponse({"ok": False, "error": "invalid secret token"}, status_code=403)

    try:
        payload = await request.json()
        if not payload or not isinstance(payload.get("update_id"), int):
            return JSONResponse({"ok": False, "error": "invalid Telegram update"}, status_code=400)

        update = Update.de_json(payload, application.bot)
        if update is not None:
            await application.process_update(update)

        return JSONResponse({"ok": True}, status_code=200)
    except Exception:
        print("[telegram_webhook] Exception:")
        traceback.print_exc()
        return JSONResponse({"ok": False, "error": "internal server error"}, status_code=500)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("webhook_server:app", host=os.getenv("HOST", "0.0.0.0"), port=int(os.getenv("PORT", "5000")), reload=False)
