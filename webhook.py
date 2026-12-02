import os

from dotenv import load_dotenv
from uvicorn import run

load_dotenv()

if __name__ == "__main__":
    host = os.getenv("HOST", "0.0.0.0")
    port = int(os.getenv("PORT", "5000"))
    run("webhook_server:app", host=host, port=port, reload=False)
