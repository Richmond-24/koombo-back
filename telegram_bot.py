import os
import re
import json
import asyncio
import logging
import sys
from typing import Any, Dict, List, Optional, Tuple

import requests
from dotenv import load_dotenv

from telegram import (
    Update,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
)
from telegram.ext import (
    Application,
    ApplicationBuilder,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    ConversationHandler,
    MessageHandler,
    filters,
)

# ============================================================
# ENVIRONMENT
# ============================================================

load_dotenv()


def normalize_webhook_path(value: Optional[str]) -> str:
    """Return a canonical Telegram webhook path without accidental double slashes."""
    candidate = (value or "/api/telegram/webhook").strip()
    if not candidate:
        return "/api/telegram/webhook"
    if not candidate.startswith("/"):
        candidate = "/" + candidate
    candidate = "/" + candidate.strip("/")
    if candidate == "/":
        return "/api/telegram/webhook"
    return candidate


def ensure_webhook_dependencies() -> None:
    """Fail early with a clear message if the PTB webhook extras are not installed."""
    try:
        import telegram
        import tornado
        logger.info("Python executable: %s", sys.executable)
        logger.info("Python version: %s", sys.version.replace("\n", " "))
        logger.info("python-telegram-bot version: %s", getattr(telegram, "__version__", "unknown"))
        logger.info("Tornado version: %s", getattr(tornado, "__version__", "unknown"))
    except Exception as exc:  # pragma: no cover - startup guard
        raise RuntimeError(
            "Webhook dependencies are missing. Install python-telegram-bot with webhook support: "
            'python -m pip install "python-telegram-bot[webhooks]"'
        ) from exc


BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", os.getenv("BOT_TOKEN", "")).strip()

BACKEND_URL = os.getenv(
    "BACKEND_URL",
    "http://localhost:5000"
).rstrip("/")

LISTING_CREATE_ENDPOINT = os.getenv(
    "LISTING_CREATE_ENDPOINT",
    "/api/telegram/listings"
)

BACKEND_SECRET = os.getenv(
    "BACKEND_SECRET",
    ""
).strip()

WEBHOOK_BASE_URL = os.getenv(
    "WEBHOOK_BASE_URL",
    ""
).strip().rstrip("/")

WEBHOOK_PATH = normalize_webhook_path(
    os.getenv(
        "WEBHOOK_PATH",
        "/api/telegram/webhook",
    )
)

WEBHOOK_SECRET = os.getenv(
    "TELEGRAM_WEBHOOK_SECRET",
    os.getenv("WEBHOOK_SECRET", ""),
).strip()

PYTHON_TELEGRAM_BOT_WEBHOOK = os.getenv(
    "PYTHON_TELEGRAM_BOT_WEBHOOK", "false"
).strip().lower() == "true"
TELEGRAM_USE_POLLER = os.getenv(
    "TELEGRAM_USE_POLLER", "false"
).strip().lower() == "true"

MAX_IMAGES = int(os.getenv("MAX_IMAGES", "10"))
MAX_VIDEOS = int(os.getenv("MAX_VIDEOS", "5"))

REQUEST_TIMEOUT = int(os.getenv("BACKEND_REQUEST_TIMEOUT", "60"))


# ============================================================
# LOGGING
# ============================================================

logging.basicConfig(
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
    level=logging.INFO,
)

logger = logging.getLogger("koombo-telegram-bot")


# ============================================================
# CONVERSATION STATES
# ============================================================

(
    CATEGORY,
    SUBCATEGORY,
    FIELD,
    PRICE,
    DESCRIPTION,
    MEDIA,
    PREVIEW,
    EDIT_MENU,
) = range(8)


# ============================================================
# CATEGORY DEFINITIONS
# ============================================================

CATEGORY_SUBCATEGORIES = {
    "Gadgets": [
        "Laptop",
        "Phone",
        "Tablet",
        "Headphones",
        "Smartwatch",
        "Monitor",
        "Camera",
        "Gaming",
        "Accessories",
        "Other",
    ],

    "Fashion": [
        "Shirt",
        "Trousers",
        "Dress",
        "Sneakers",
        "Shoes",
        "Jacket",
        "Bag",
        "Backpack",
        "Accessories",
        "Other",
    ],

    "Food": [
        "Meals",
        "Fast Food",
        "Drinks",
        "Pastries",
        "Snacks",
        "Other",
    ],

    "Books": [
        "Textbook",
        "Lecture Notes",
        "Past Questions",
        "Novel",
        "Other",
    ],

    "Home & Furniture": [
        "Chair",
        "Bed",
        "Table",
        "Wardrobe",
        "Sofa",
        "Appliance",
        "Other",
    ],

    "Services": [
        "Tutoring",
        "Graphic Design",
        "Photography",
        "Programming",
        "Repairs",
        "Delivery",
        "Other",
    ],

    "Other": [
        "Other",
    ],
}


# ============================================================
# COMMON BUTTON OPTIONS
# ============================================================

PROCESSOR_OPTIONS = [
    "Intel Core i3",
    "Intel Core i5",
    "Intel Core i7",
    "Intel Core i9",
    "AMD Ryzen 3",
    "AMD Ryzen 5",
    "AMD Ryzen 7",
    "AMD Ryzen 9",
    "Apple Silicon",
    "Other",
]

RAM_OPTIONS = [
    "4GB",
    "8GB",
    "16GB",
    "32GB",
    "64GB",
    "Other",
]

STORAGE_OPTIONS = [
    "64GB",
    "128GB",
    "256GB",
    "512GB",
    "1TB",
    "2TB",
    "Other",
]

CONDITION_OPTIONS = [
    "Brand New",
    "Like New",
    "Good",
    "Fair",
    "Used",
]

CONNECTION_OPTIONS = [
    "Bluetooth",
    "Wired",
    "Wireless",
    "USB",
    "USB-C",
    "Other",
]

COMPATIBILITY_OPTIONS = [
    "Android",
    "iPhone",
    "Android & iPhone",
    "Windows",
    "Mac",
    "Universal",
    "Other",
]

GENDER_OPTIONS = [
    "Male",
    "Female",
    "Unisex",
]

SIZE_OPTIONS = [
    "XS",
    "S",
    "M",
    "L",
    "XL",
    "XXL",
    "Other",
]

COLOR_OPTIONS = [
    "Black",
    "White",
    "Red",
    "Blue",
    "Green",
    "Yellow",
    "Brown",
    "Grey",
    "Pink",
    "Purple",
    "Other",
]

AVAILABILITY_OPTIONS = [
    "Available Now",
    "Pre-order",
    "Limited Availability",
]

CAMERA_TYPE_OPTIONS = [
    "DSLR",
    "Mirrorless",
    "Point & Shoot",
    "Action Camera",
    "Other",
]

GAMING_PRODUCT_OPTIONS = [
    "Gaming Laptop",
    "Gaming PC",
    "PlayStation",
    "Xbox",
    "Nintendo",
    "Controller",
    "Gaming Accessories",
    "Other",
]


# ============================================================
# UTILITY FUNCTIONS
# ============================================================

def safe_callback_value(value: str) -> str:
    """
    Telegram callback_data has a maximum size.
    Keep values short enough.
    """
    return str(value)[:50]


def build_keyboard(
    values: List[str],
    prefix: str,
    columns: int = 2,
) -> InlineKeyboardMarkup:

    buttons = []

    for value in values:
        buttons.append(
            InlineKeyboardButton(
                value,
                callback_data=f"{prefix}:{safe_callback_value(value)}",
            )
        )

    rows = []

    for i in range(0, len(buttons), columns):
        rows.append(buttons[i:i + columns])

    return InlineKeyboardMarkup(rows)


def add_navigation_buttons(
    keyboard: List[List[InlineKeyboardButton]],
    back_callback: Optional[str] = None,
    cancel_callback: str = "nav:cancel",
) -> InlineKeyboardMarkup:

    row = []

    if back_callback:
        row.append(
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data=back_callback,
            )
        )

    row.append(
        InlineKeyboardButton(
            "❌ Cancel",
            callback_data=cancel_callback,
        )
    )

    keyboard.append(row)

    return InlineKeyboardMarkup(keyboard)


def display_money(value: Any) -> str:

    if value is None or value == "":
        return "Not set"

    try:
        number = float(value)

        if number.is_integer():
            return f"₵{int(number):,}"

        return f"₵{number:,.2f}"

    except Exception:
        return str(value)


# ============================================================
# DRAFT MANAGEMENT
# ============================================================

def new_draft(update: Update) -> Dict[str, Any]:

    user = update.effective_user

    return {
        "telegramUserId": str(user.id) if user else "",
        "telegramUsername": user.username if user else "",
        "telegramFirstName": user.first_name if user else "",
        "telegramLastName": user.last_name if user else "",

        "category": "",
        "subcategory": "",

        "productName": "",
        "name": "",

        "brand": "",
        "model": "",
        "condition": "",

        "price": None,
        "description": "",

        "attributes": {},

        # Telegram file IDs
        "image_file_ids": [],
        "video_file_ids": [],

        # Populated by backend after Cloudinary upload
        "imageUrls": [],
        "videoUrls": [],

        # Detailed media metadata
        "media": [],

        "createdBy": {
            "telegramUserId": str(user.id) if user else "",
            "telegramUsername": user.username if user else "",
        },

        # Internal bot state
        "_field_index": 0,
        "_field_sequence": [],
        "_waiting_custom_field": None,

        "_editing_price": False,
        "_editing_description": False,
        "_editing_product_name": False,
    }


def get_draft(context: ContextTypes.DEFAULT_TYPE) -> Dict[str, Any]:

    draft = context.user_data.get("listing_draft")

    if not draft:
        raise ValueError("No active listing draft.")

    return draft


async def telegram_user_is_linked(telegram_user_id: int) -> bool:
    if not BACKEND_SECRET:
        return False
    try:
        response = await asyncio.to_thread(
            requests.post,
            f"{BACKEND_URL}/api/telegram/authorize",
            json={"telegramUserId": str(telegram_user_id)},
            headers={"x-backend-secret": BACKEND_SECRET},
            timeout=REQUEST_TIMEOUT,
        )
        response.raise_for_status()
        return bool(response.json().get("authorized"))
    except Exception as exc:
        logger.warning("Telegram seller authorization check failed: %s", exc)
        return False


# ============================================================
# START / MAIN MENU
# ============================================================

async def start(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):
    """Send /start through the Node account-linking and welcome flow."""
    context.user_data.clear()
    if update.message:
        await handle_agent_message(update, context)


async def sell(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    user = update.effective_user
    if not user or not await telegram_user_is_linked(user.id):
        target = update.effective_message
        if target:
            await target.reply_text("Connect your Koombo seller account first using the one-time link sent to your verified seller email.")
        return ConversationHandler.END

    query = update.callback_query

    if query:
        await query.answer()

    context.user_data["listing_draft"] = new_draft(update)

    keyboard = []

    categories = list(CATEGORY_SUBCATEGORIES.keys())

    for i in range(0, len(categories), 2):

        row = []

        for category in categories[i:i + 2]:

            row.append(
                InlineKeyboardButton(
                    category,
                    callback_data=f"category:{safe_callback_value(category)}",
                )
            )

        keyboard.append(row)

    keyboard.append(
        [
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            )
        ]
    )

    text = (
        "🛍️ *Create New Listing*\n\n"
        "Step 1 of 7\n\n"
        "Choose a category:"
    )

    if query:
        await query.edit_message_text(
            text,
            parse_mode="Markdown",
            reply_markup=InlineKeyboardMarkup(keyboard),
        )
    else:
        await update.message.reply_text(
            text,
            parse_mode="Markdown",
            reply_markup=InlineKeyboardMarkup(keyboard),
        )

    return CATEGORY


# ============================================================
# CATEGORY
# ============================================================

async def category_selected(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    category = query.data.split(":", 1)[1]

    draft = get_draft(context)

    draft["category"] = category
    draft["subcategory"] = ""
    draft["_field_index"] = 0

    subcategories = CATEGORY_SUBCATEGORIES.get(category, ["Other"])

    keyboard = []

    for i in range(0, len(subcategories), 2):

        row = []

        for subcategory in subcategories[i:i + 2]:

            row.append(
                InlineKeyboardButton(
                    subcategory,
                    callback_data=(
                        f"subcategory:{safe_callback_value(subcategory)}"
                    ),
                )
            )

        keyboard.append(row)

    keyboard.append(
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data="nav:category",
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    )

    await query.edit_message_text(
        f"📂 *Category:* {category}\n\n"
        f"Step 2 of 7\n\n"
        f"Choose the product/service type:",
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return SUBCATEGORY


# ============================================================
# SUBCATEGORY
# ============================================================

async def subcategory_selected(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    subcategory = query.data.split(":", 1)[1]

    draft = get_draft(context)

    draft["subcategory"] = subcategory
    draft["_field_index"] = 0
    draft["_field_sequence"] = field_sequence(
        draft["category"],
        subcategory,
    )

    await query.edit_message_text(
        f"📂 *{draft['category']}*\n"
        f"📦 *{subcategory}*\n\n"
        "Now let's add the product details.",
        parse_mode="Markdown",
    )

    return await ask_current_field(update, context)


# ============================================================
# FIELD DEFINITIONS
# ============================================================

def field_sequence(
    category: str,
    subcategory: str,
) -> List[Dict[str, Any]]:

    # --------------------------------------------------------
    # GADGETS
    # --------------------------------------------------------

    if category == "Gadgets":

        if subcategory == "Laptop":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "buttons",
                    "options": [
                        "Apple",
                        "HP",
                        "Dell",
                        "Lenovo",
                        "ASUS",
                        "Acer",
                        "Microsoft",
                        "Other",
                    ],
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "processor",
                    "label": "Processor",
                    "type": "buttons",
                    "options": PROCESSOR_OPTIONS,
                },
                {
                    "key": "ram",
                    "label": "RAM",
                    "type": "buttons",
                    "options": RAM_OPTIONS,
                },
                {
                    "key": "storage",
                    "label": "Storage",
                    "type": "buttons",
                    "options": STORAGE_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Phone":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "buttons",
                    "options": [
                        "Apple",
                        "Samsung",
                        "Tecno",
                        "Infinix",
                        "Xiaomi",
                        "Google",
                        "OnePlus",
                        "Huawei",
                        "Nokia",
                        "Other",
                    ],
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "storage",
                    "label": "Storage",
                    "type": "buttons",
                    "options": STORAGE_OPTIONS,
                },
                {
                    "key": "ram",
                    "label": "RAM",
                    "type": "buttons",
                    "options": RAM_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Tablet":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "storage",
                    "label": "Storage",
                    "type": "buttons",
                    "options": STORAGE_OPTIONS,
                },
                {
                    "key": "screenSize",
                    "label": "Screen Size",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Headphones":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "connection",
                    "label": "Connection",
                    "type": "buttons",
                    "options": CONNECTION_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Smartwatch":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "compatibility",
                    "label": "Compatibility",
                    "type": "buttons",
                    "options": COMPATIBILITY_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Gaming":

            return [
                {
                    "key": "gamingProductType",
                    "label": "Gaming Product Type",
                    "type": "buttons",
                    "options": GAMING_PRODUCT_OPTIONS,
                },
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Monitor":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "screenSize",
                    "label": "Screen Size",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Camera":

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "cameraType",
                    "label": "Camera Type",
                    "type": "buttons",
                    "options": CAMERA_TYPE_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Accessories":

            return [
                {
                    "key": "productName",
                    "label": "Product Name",
                    "type": "text",
                },
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        return [
            {
                "key": "productName",
                "label": "Product Name",
                "type": "text",
            },
            {
                "key": "brand",
                "label": "Brand",
                "type": "text",
            },
            {
                "key": "model",
                "label": "Model",
                "type": "text",
            },
            {
                "key": "condition",
                "label": "Condition",
                "type": "buttons",
                "options": CONDITION_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # FASHION
    # --------------------------------------------------------

    if category == "Fashion":

        if subcategory in [
            "Shirt",
            "Trousers",
            "Dress",
            "Jacket",
        ]:

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "gender",
                    "label": "Gender",
                    "type": "buttons",
                    "options": GENDER_OPTIONS,
                },
                {
                    "key": "size",
                    "label": "Size",
                    "type": "buttons",
                    "options": SIZE_OPTIONS,
                },
                {
                    "key": "color",
                    "label": "Color",
                    "type": "buttons",
                    "options": COLOR_OPTIONS,
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory in [
            "Sneakers",
            "Shoes",
        ]:

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "model",
                    "label": "Model",
                    "type": "text",
                },
                {
                    "key": "size",
                    "label": "Size",
                    "type": "text",
                },
                {
                    "key": "gender",
                    "label": "Gender",
                    "type": "buttons",
                    "options": GENDER_OPTIONS,
                },
                {
                    "key": "color",
                    "label": "Color",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory in [
            "Bag",
            "Backpack",
        ]:

            return [
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "color",
                    "label": "Color",
                    "type": "text",
                },
                {
                    "key": "material",
                    "label": "Material",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Accessories":

            return [
                {
                    "key": "productName",
                    "label": "Product Name",
                    "type": "text",
                },
                {
                    "key": "brand",
                    "label": "Brand",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        return [
            {
                "key": "productName",
                "label": "Product Name",
                "type": "text",
            },
            {
                "key": "brand",
                "label": "Brand",
                "type": "text",
            },
            {
                "key": "condition",
                "label": "Condition",
                "type": "buttons",
                "options": CONDITION_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # FOOD
    # --------------------------------------------------------

    if category == "Food":

        return [
            {
                "key": "productName",
                "label": "Product Name",
                "type": "text",
            },
            {
                "key": "portion",
                "label": "Portion / Size",
                "type": "text",
            },
            {
                "key": "availability",
                "label": "Availability",
                "type": "buttons",
                "options": AVAILABILITY_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # BOOKS
    # --------------------------------------------------------

    if category == "Books":

        if subcategory == "Textbook":

            return [
                {
                    "key": "title",
                    "label": "Book Title",
                    "type": "text",
                },
                {
                    "key": "author",
                    "label": "Author",
                    "type": "text",
                },
                {
                    "key": "course",
                    "label": "Course",
                    "type": "text",
                },
                {
                    "key": "edition",
                    "label": "Edition",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Lecture Notes":

            return [
                {
                    "key": "title",
                    "label": "Title",
                    "type": "text",
                },
                {
                    "key": "course",
                    "label": "Course",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        if subcategory == "Past Questions":

            return [
                {
                    "key": "title",
                    "label": "Title",
                    "type": "text",
                },
                {
                    "key": "course",
                    "label": "Course",
                    "type": "text",
                },
                {
                    "key": "year",
                    "label": "Year",
                    "type": "text",
                },
                {
                    "key": "condition",
                    "label": "Condition",
                    "type": "buttons",
                    "options": CONDITION_OPTIONS,
                },
            ]

        return [
            {
                "key": "title",
                "label": "Book Title",
                "type": "text",
            },
            {
                "key": "author",
                "label": "Author",
                "type": "text",
            },
            {
                "key": "condition",
                "label": "Condition",
                "type": "buttons",
                "options": CONDITION_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # HOME & FURNITURE
    # --------------------------------------------------------

    if category == "Home & Furniture":

        return [
            {
                "key": "productName",
                "label": "Product Name",
                "type": "text",
            },
            {
                "key": "brand",
                "label": "Brand",
                "type": "text",
            },
            {
                "key": "material",
                "label": "Material",
                "type": "text",
            },
            {
                "key": "size",
                "label": "Size",
                "type": "text",
            },
            {
                "key": "condition",
                "label": "Condition",
                "type": "buttons",
                "options": CONDITION_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # SERVICES
    # --------------------------------------------------------

    if category == "Services":

        return [
            {
                "key": "serviceName",
                "label": "Service Name",
                "type": "text",
            },
            {
                "key": "location",
                "label": "Service Location",
                "type": "text",
            },
            {
                "key": "availability",
                "label": "Availability",
                "type": "buttons",
                "options": AVAILABILITY_OPTIONS,
            },
        ]

    # --------------------------------------------------------
    # OTHER
    # --------------------------------------------------------

    return [
        {
            "key": "productName",
            "label": "Product Name",
            "type": "text",
        },
        {
            "key": "condition",
            "label": "Condition",
            "type": "buttons",
            "options": CONDITION_OPTIONS,
        },
    ]


# ============================================================
# FIELD DISPLAY
# ============================================================

def get_field_value(
    draft: Dict[str, Any],
    key: str,
) -> Any:

    if key in draft and draft.get(key) not in [
        None,
        "",
    ]:
        return draft.get(key)

    return draft.get("attributes", {}).get(key)


def set_field_value(
    draft: Dict[str, Any],
    key: str,
    value: Any,
):

    if "attributes" not in draft:
        draft["attributes"] = {}

    draft["attributes"][key] = value

    # Preserve important fields at top level
    if key == "brand":
        draft["brand"] = value

    elif key == "model":
        draft["model"] = value

    elif key == "condition":
        draft["condition"] = value

    elif key == "productName":
        draft["productName"] = value
        draft["name"] = value

    elif key in [
        "title",
        "serviceName",
    ]:

        if not draft.get("productName"):
            draft["productName"] = value
            draft["name"] = value


# ============================================================
# ASK CURRENT FIELD
# ============================================================

async def ask_current_field(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    sequence = draft.get("_field_sequence", [])

    index = draft.get("_field_index", 0)

    # Finished all dynamic fields
    if index >= len(sequence):

        return await ask_product_name(
            update,
            context,
        )

    field = sequence[index]

    key = field["key"]
    label = field["label"]

    # Skip product name if already collected
    existing_value = get_field_value(draft, key)

    if existing_value not in [
        None,
        "",
    ]:

        draft["_field_index"] += 1

        return await ask_current_field(
            update,
            context,
        )

    back_callback = (
        "nav:subcategory"
        if index == 0
        else "field:back"
    )

    if field["type"] == "buttons":

        keyboard = []

        options = field.get("options", [])

        for i in range(0, len(options), 2):

            row = []

            for option in options[i:i + 2]:

                row.append(
                    InlineKeyboardButton(
                        option,
                        callback_data=(
                            f"field:{safe_callback_value(option)}"
                        ),
                    )
                )

            keyboard.append(row)

        keyboard.append(
            [
                InlineKeyboardButton(
                    "⬅️ Back",
                    callback_data=back_callback,
                ),
                InlineKeyboardButton(
                    "❌ Cancel",
                    callback_data="nav:cancel",
                ),
            ]
        )

        await send_or_edit(
            update,
            (
                f"📝 *{label}*\n\n"
                f"Step 3 of 7\n\n"
                "Choose an option:"
            ),
            reply_markup=InlineKeyboardMarkup(keyboard),
        )

        return FIELD

    keyboard = [
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data=back_callback,
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    ]

    await send_or_edit(
        update,
        (
            f"📝 *{label}*\n\n"
            "Please type your answer."
        ),
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return FIELD


# ============================================================
# BUTTON FIELD
# ============================================================

async def field_button_selected(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    sequence = draft.get("_field_sequence", [])

    index = draft.get("_field_index", 0)

    if index >= len(sequence):

        return await ask_product_name(
            update,
            context,
        )

    field = sequence[index]

    value = query.data.split(":", 1)[1]

    # --------------------------------------------------------
    # OTHER
    # --------------------------------------------------------

    if value == "Other":

        draft["_waiting_custom_field"] = field["key"]

        await query.edit_message_text(
            f"✏️ *{field['label']}*\n\n"
            "You selected *Other*.\n"
            "Please type your answer:",
            parse_mode="Markdown",
        )

        return FIELD

    # --------------------------------------------------------
    # NORMAL VALUE
    # --------------------------------------------------------

    set_field_value(
        draft,
        field["key"],
        value,
    )

    draft["_field_index"] += 1

    return await ask_current_field(
        update,
        context,
    )


# ============================================================
# TEXT FIELD
# ============================================================

async def field_text_input(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    text = (update.message.text or "").strip()

    if not text:

        await update.message.reply_text(
            "Please enter a value."
        )

        return FIELD

    # Custom value after "Other"
    custom_key = draft.get("_waiting_custom_field")

    if custom_key:

        set_field_value(
            draft,
            custom_key,
            text,
        )

        draft["_waiting_custom_field"] = None
        draft["_field_index"] += 1

        return await ask_current_field(
            update,
            context,
        )

    sequence = draft.get("_field_sequence", [])

    index = draft.get("_field_index", 0)

    if index >= len(sequence):

        return await ask_product_name(
            update,
            context,
        )

    field = sequence[index]

    set_field_value(
        draft,
        field["key"],
        text,
    )

    draft["_field_index"] += 1

    return await ask_current_field(
        update,
        context,
    )


# ============================================================
# PRODUCT NAME
# ============================================================

async def ask_product_name(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    if draft.get("productName"):

        return await ask_price(
            update,
            context,
        )

    keyboard = [
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data="nav:dynamic",
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    ]

    await send_or_edit(
        update,
        (
            "🏷️ *Product Name*\n\n"
            "What are you selling?\n\n"
            "Example:\n"
            "`iPhone 13 Pro 128GB`\n"
            "`Calculus Textbook`\n"
            "`Graphic Design Service`"
        ),
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return FIELD


async def product_name_input(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    value = (update.message.text or "").strip()

    if not value:

        await update.message.reply_text(
            "Please enter the product name."
        )

        return FIELD

    draft["productName"] = value
    draft["name"] = value

    return await ask_price(
        update,
        context,
    )


# ============================================================
# PRICE
# ============================================================

async def ask_price(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    keyboard = [
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data="nav:product",
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    ]

    await send_or_edit(
        update,
        (
            "💰 *Price*\n\n"
            "Enter the price in Ghana cedis.\n\n"
            "Example:\n"
            "`250`\n"
            "`1,500`\n"
            "`99.50`"
        ),
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return PRICE


async def price_input(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    text = (update.message.text or "").strip()

    cleaned = re.sub(
        r"[₵,\s]",
        "",
        text,
    )

    try:

        price = float(cleaned)

        if price <= 0:
            raise ValueError

    except Exception:

        await update.message.reply_text(
            "❌ Invalid price.\n\n"
            "Please enter a valid amount such as `250` or `1500`.",
            parse_mode="Markdown",
        )

        return PRICE

    draft["price"] = price

    # IMPORTANT:
    # If user came here from Edit Price,
    # return directly to preview.
    if draft.get("_editing_price"):

        draft["_editing_price"] = False

        await show_preview(
            update,
            context,
        )

        return PREVIEW

    return await ask_description(
        update,
        context,
    )


# ============================================================
# DESCRIPTION
# ============================================================

async def ask_description(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    keyboard = [
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data="nav:price",
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    ]

    await send_or_edit(
        update,
        (
            "📝 *Description*\n\n"
            "Tell buyers about the item.\n\n"
            "You can include:\n"
            "• Key features\n"
            "• Condition details\n"
            "• What is included\n"
            "• Delivery information\n"
            "• Any important notes"
        ),
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return DESCRIPTION


async def description_input(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    text = (update.message.text or "").strip()

    if not text:

        await update.message.reply_text(
            "Please enter a description."
        )

        return DESCRIPTION

    draft["description"] = text

    # IMPORTANT:
    # If editing description, return to preview.
    if draft.get("_editing_description"):

        draft["_editing_description"] = False

        await show_preview(
            update,
            context,
        )

        return PREVIEW

    return await ask_media(
        update,
        context,
    )


# ============================================================
# MEDIA
# ============================================================

async def ask_media(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    image_count = len(
        draft.get("image_file_ids", [])
    )

    video_count = len(
        draft.get("video_file_ids", [])
    )

    keyboard = [
        [
            InlineKeyboardButton(
                "✅ Done",
                callback_data="media:done",
            ),
        ],
        [
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ],
    ]

    await send_or_edit(
        update,
        (
            "📸 *Product Media*\n\n"
            "Send photos and/or videos of your item.\n\n"
            f"🖼️ Photos: *{image_count}/{MAX_IMAGES}*\n"
            f"🎥 Videos: *{video_count}/{MAX_VIDEOS}*\n\n"
            "You can send multiple images one after another.\n"
            "When finished, press *Done*."
        ),
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return MEDIA


async def handle_photo(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    photos = draft.setdefault(
        "image_file_ids",
        [],
    )

    if len(photos) >= MAX_IMAGES:

        await update.message.reply_text(
            f"Maximum of {MAX_IMAGES} images reached.\n"
            "Press Done to continue."
        )

        return MEDIA

    photo = update.message.photo[-1]

    file_id = photo.file_id

    if file_id not in photos:

        photos.append(file_id)

        draft.setdefault(
            "media",
            [],
        ).append(
            {
                "type": "image",
                "fileId": file_id,
                "telegramFileId": file_id,
                "messageId": update.message.message_id,
                "mediaGroupId": (
                    update.message.media_group_id
                    if update.message.media_group_id
                    else None
                ),
            }
        )

    await update.message.reply_text(
        f"✅ Image added.\n\n"
        f"🖼️ Images: {len(photos)}/{MAX_IMAGES}\n"
        f"🎥 Videos: {len(draft.get('video_file_ids', []))}/{MAX_VIDEOS}\n\n"
        "Send another image/video or press Done.",
        reply_markup=InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        "✅ Done",
                        callback_data="media:done",
                    )
                ],
                [
                    InlineKeyboardButton(
                        "❌ Cancel",
                        callback_data="nav:cancel",
                    )
                ],
            ]
        ),
    )

    return MEDIA


async def handle_video(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    videos = draft.setdefault(
        "video_file_ids",
        [],
    )

    if len(videos) >= MAX_VIDEOS:

        await update.message.reply_text(
            f"Maximum of {MAX_VIDEOS} videos reached.\n"
            "Press Done to continue."
        )

        return MEDIA

    video = update.message.video

    file_id = video.file_id

    if file_id not in videos:

        videos.append(file_id)

        draft.setdefault(
            "media",
            [],
        ).append(
            {
                "type": "video",
                "fileId": file_id,
                "telegramFileId": file_id,
                "messageId": update.message.message_id,
                "mediaGroupId": (
                    update.message.media_group_id
                    if update.message.media_group_id
                    else None
                ),
            }
        )

    await update.message.reply_text(
        f"✅ Video added.\n\n"
        f"🖼️ Images: {len(draft.get('image_file_ids', []))}/{MAX_IMAGES}\n"
        f"🎥 Videos: {len(videos)}/{MAX_VIDEOS}\n\n"
        "Send another image/video or press Done.",
        reply_markup=InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        "✅ Done",
                        callback_data="media:done",
                    )
                ],
                [
                    InlineKeyboardButton(
                        "❌ Cancel",
                        callback_data="nav:cancel",
                    )
                ],
            ]
        ),
    )

    return MEDIA


async def media_done(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    image_count = len(
        draft.get("image_file_ids", [])
    )

    video_count = len(
        draft.get("video_file_ids", [])
    )

    if image_count == 0 and video_count == 0:

        await query.answer(
            "Please add at least one photo or video.",
            show_alert=True,
        )

        return MEDIA

    return await show_preview(
        update,
        context,
    )


# ============================================================
# PREVIEW
# ============================================================

def format_attributes(
    draft: Dict[str, Any],
) -> str:

    attributes = draft.get(
        "attributes",
        {},
    )

    if not attributes:
        return "None"

    lines = []

    for key, value in attributes.items():

        if value in [
            None,
            "",
        ]:
            continue

        label = re.sub(
            r"(?<!^)(?=[A-Z])",
            " ",
            str(key),
        )

        label = label.replace(
            "_",
            " ",
        ).title()

        lines.append(
            f"• *{label}:* {value}"
        )

    return "\n".join(lines) or "None"


def format_preview(
    draft: Dict[str, Any],
) -> str:

    images = len(
        draft.get("image_file_ids", [])
    )

    videos = len(
        draft.get("video_file_ids", [])
    )

    return (
        "📋 *LISTING PREVIEW*\n\n"

        f"📂 *Category:* {draft.get('category') or 'Not set'}\n"
        f"📦 *Type:* {draft.get('subcategory') or 'Not set'}\n\n"

        f"🏷️ *Product:* "
        f"{draft.get('productName') or draft.get('name') or 'Not set'}\n"

        f"🏢 *Brand:* "
        f"{draft.get('brand') or 'Not set'}\n"

        f"🔖 *Model:* "
        f"{draft.get('model') or 'Not set'}\n"

        f"📦 *Condition:* "
        f"{draft.get('condition') or 'Not set'}\n\n"

        f"⚙️ *Additional Details:*\n"
        f"{format_attributes(draft)}\n\n"

        f"💰 *Price:* "
        f"{display_money(draft.get('price'))}\n\n"

        f"📝 *Description:*\n"
        f"{draft.get('description') or 'Not set'}\n\n"

        f"🖼️ *Images:* {images}\n"
        f"🎥 *Videos:* {videos}\n\n"

        "Please review everything before submitting."
    )


async def show_preview(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    keyboard = [
        [
            InlineKeyboardButton(
                "🚀 Submit Listing",
                callback_data="preview:submit",
            )
        ],
        [
            InlineKeyboardButton(
                "✏️ Edit",
                callback_data="preview:edit",
            )
        ],
        [
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            )
        ],
    ]

    await send_or_edit(
        update,
        format_preview(draft),
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return PREVIEW


# ============================================================
# EDIT MENU
# ============================================================

async def edit_menu(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    keyboard = [
        [
            InlineKeyboardButton(
                "🏷️ Product Name",
                callback_data="edit:product",
            )
        ],
        [
            InlineKeyboardButton(
                "💰 Price",
                callback_data="edit:price",
            ),
            InlineKeyboardButton(
                "📝 Description",
                callback_data="edit:description",
            ),
        ],
        [
            InlineKeyboardButton(
                "📸 Media",
                callback_data="edit:media",
            )
        ],
        [
            InlineKeyboardButton(
                "⬅️ Back to Preview",
                callback_data="edit:preview",
            )
        ],
    ]

    await query.edit_message_text(
        "✏️ *Edit Listing*\n\n"
        "Choose what you want to change:",
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return EDIT_MENU


# ============================================================
# EDIT PRODUCT
# ============================================================

async def edit_product(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    draft["_editing_product_name"] = True

    await query.edit_message_text(
        "🏷️ *Edit Product Name*\n\n"
        f"Current:\n"
        f"`{draft.get('productName') or 'Not set'}`\n\n"
        "Enter the new product name:",
        parse_mode="Markdown",
    )

    return FIELD


async def edit_product_input(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    value = (update.message.text or "").strip()

    if not value:

        await update.message.reply_text(
            "Please enter a product name."
        )

        return FIELD

    draft["productName"] = value
    draft["name"] = value
    draft["_editing_product_name"] = False

    await show_preview(
        update,
        context,
    )

    return PREVIEW


# ============================================================
# EDIT PRICE
# ============================================================

async def edit_price(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    draft["_editing_price"] = True

    await query.edit_message_text(
        "💰 *Edit Price*\n\n"
        f"Current price: *{display_money(draft.get('price'))}*\n\n"
        "Enter the new price:",
        parse_mode="Markdown",
    )

    return PRICE


# ============================================================
# EDIT DESCRIPTION
# ============================================================

async def edit_description(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    draft["_editing_description"] = True

    await query.edit_message_text(
        "📝 *Edit Description*\n\n"
        f"Current description:\n"
        f"{draft.get('description') or 'Not set'}\n\n"
        "Enter the new description:",
        parse_mode="Markdown",
    )

    return DESCRIPTION


# ============================================================
# EDIT MEDIA
# ============================================================

async def edit_media(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    draft["image_file_ids"] = []
    draft["video_file_ids"] = []
    draft["media"] = []

    await query.edit_message_text(
        "📸 *Replace Listing Media*\n\n"
        "The previous media selection has been cleared.\n\n"
        f"🖼️ Max images: {MAX_IMAGES}\n"
        f"🎥 Max videos: {MAX_VIDEOS}\n\n"
        "Send your new photos/videos, then press Done.",
        parse_mode="Markdown",
    )

    return MEDIA


# ============================================================
# SUBMIT
# ============================================================

def clean_draft_for_backend(
    draft: Dict[str, Any],
) -> Dict[str, Any]:

    # Deep-ish copy through JSON
    payload = json.loads(
        json.dumps(draft)
    )

    # Remove internal bot state
    internal_keys = [
        key
        for key in payload.keys()
        if key.startswith("_")
    ]

    for key in internal_keys:
        payload.pop(key, None)

    # Backend metadata
    payload["source"] = "telegram"

    payload["status"] = "pending"

    # Compatibility
    if not payload.get("name"):
        payload["name"] = payload.get(
            "productName",
            "",
        )

    if not payload.get("productName"):
        payload["productName"] = payload.get(
            "name",
            "",
        )

    # Ensure arrays always exist
    payload["image_file_ids"] = payload.get(
        "image_file_ids",
        [],
    ) or []

    payload["video_file_ids"] = payload.get(
        "video_file_ids",
        [],
    ) or []

    payload["imageUrls"] = payload.get(
        "imageUrls",
        [],
    ) or []

    payload["videoUrls"] = payload.get(
        "videoUrls",
        [],
    ) or []

    payload["media"] = payload.get(
        "media",
        [],
    ) or []

    return payload


def send_listing_to_backend(
    payload: Dict[str, Any],
) -> Tuple[bool, str]:

    endpoint = LISTING_CREATE_ENDPOINT

    if not endpoint.startswith("/"):
        endpoint = "/" + endpoint

    url = f"{BACKEND_URL}{endpoint}"

    headers = {
        "Content-Type": "application/json",
    }

    if BACKEND_SECRET:

        headers[
            "x-telegram-secret"
        ] = BACKEND_SECRET

    logger.info(
        "Sending Telegram listing to backend: %s",
        url,
    )

    try:

        response = requests.post(
            url,
            json=payload,
            headers=headers,
            timeout=REQUEST_TIMEOUT,
        )

        logger.info(
            "Backend response: HTTP %s",
            response.status_code,
        )

        try:
            data = response.json()
        except Exception:
            data = {
                "raw": response.text
            }

        if 200 <= response.status_code < 300:

            logger.info(
                "Listing successfully created."
            )

            return True, json.dumps(
                data,
                ensure_ascii=False,
            )

        logger.error(
            "Backend rejected listing: %s",
            response.text,
        )

        return False, (
            f"HTTP {response.status_code}: "
            f"{response.text[:1000]}"
        )

    except requests.RequestException as exc:

        logger.exception(
            "Backend request failed."
        )

        return False, str(exc)


async def submit_listing(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    payload = clean_draft_for_backend(
        draft
    )

    # --------------------------------------------------------
    # IMPORTANT VALIDATION
    # --------------------------------------------------------

    required = [
        "category",
        "subcategory",
        "price",
        "description",
    ]

    missing = []

    for field in required:

        value = payload.get(field)

        if value is None or value == "":

            missing.append(field)

    if not payload.get("productName"):

        missing.append("productName")

    if missing:

        await query.edit_message_text(
            "❌ *Listing is incomplete.*\n\n"
            "Missing:\n"
            + "\n".join(
                f"• {item}"
                for item in missing
            ),
            parse_mode="Markdown",
        )

        return PREVIEW

    if (
        len(payload.get("image_file_ids", [])) == 0
        and len(payload.get("video_file_ids", [])) == 0
    ):

        await query.edit_message_text(
            "❌ Please add at least one image or video.",
            parse_mode="Markdown",
        )

        return MEDIA

    # --------------------------------------------------------
    # SHOW PROCESSING
    # --------------------------------------------------------

    await query.edit_message_text(
        "⏳ *Submitting your listing...*\n\n"
        "Please wait while Koombo sends the listing "
        "to the server.",
        parse_mode="Markdown",
    )

    # --------------------------------------------------------
    # FIXED ASYNC EXECUTOR
    # --------------------------------------------------------

    loop = asyncio.get_running_loop()

    success, response = await loop.run_in_executor(
        None,
        send_listing_to_backend,
        payload,
    )

    if success:

        logger.info(
            "Telegram listing submitted successfully "
            "for user %s",
            payload.get("telegramUserId"),
        )

        await query.edit_message_text(
            "✅ *Listing submitted successfully!*\n\n"
            "Your listing has been sent to Koombo.\n\n"
            "📌 Status: *Pending Admin Approval*\n\n"
            "Your listing will only become visible "
            "after it has been approved.",
            parse_mode="Markdown",
        )

        context.user_data.pop(
            "listing_draft",
            None,
        )

        return ConversationHandler.END

    logger.error(
        "Telegram listing submission failed: %s",
        response,
    )

    await query.edit_message_text(
        "❌ *Could not submit your listing.*\n\n"
        "The listing was NOT marked as successfully "
        "submitted.\n\n"
        "Please try again.\n\n"
        f"Server response:\n"
        f"`{response[:700]}`",
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(
            [
                [
                    InlineKeyboardButton(
                        "🔄 Back to Preview",
                        callback_data="edit:preview",
                    )
                ],
                [
                    InlineKeyboardButton(
                        "❌ Cancel",
                        callback_data="nav:cancel",
                    )
                ],
            ]
        ),
    )

    return PREVIEW


# ============================================================
# NAVIGATION
# ============================================================

async def back_to_category(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    return await sell(
        update,
        context,
    )


async def back_to_subcategory(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    if query:
        await query.answer()

    draft = get_draft(context)

    category = draft.get("category")

    subcategories = CATEGORY_SUBCATEGORIES.get(
        category,
        ["Other"],
    )

    keyboard = []

    for i in range(0, len(subcategories), 2):

        row = []

        for subcategory in subcategories[i:i + 2]:

            row.append(
                InlineKeyboardButton(
                    subcategory,
                    callback_data=(
                        f"subcategory:{safe_callback_value(subcategory)}"
                    ),
                )
            )

        keyboard.append(row)

    keyboard.append(
        [
            InlineKeyboardButton(
                "⬅️ Back",
                callback_data="nav:category",
            ),
            InlineKeyboardButton(
                "❌ Cancel",
                callback_data="nav:cancel",
            ),
        ]
    )

    await send_or_edit(
        update,
        f"📂 *{category}*\n\n"
        "Choose the product/service type:",
        parse_mode="Markdown",
        reply_markup=InlineKeyboardMarkup(keyboard),
    )

    return SUBCATEGORY


async def field_back(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    query = update.callback_query

    await query.answer()

    draft = get_draft(context)

    sequence = draft.get("_field_sequence", [])

    index = draft.get("_field_index", 0)

    if index <= 0:

        return await back_to_subcategory(
            update,
            context,
        )

    # Remove current/previous field carefully
    previous_index = index - 1

    if previous_index < len(sequence):

        previous_field = sequence[
            previous_index
        ]

        key = previous_field["key"]

        draft.get(
            "attributes",
            {}
        ).pop(
            key,
            None,
        )

        if key == "brand":
            draft["brand"] = ""

        elif key == "model":
            draft["model"] = ""

        elif key == "condition":
            draft["condition"] = ""

        elif key == "productName":
            draft["productName"] = ""
            draft["name"] = ""

    draft["_field_index"] = previous_index

    return await ask_current_field(
        update,
        context,
    )


async def back_to_dynamic(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    sequence = draft.get("_field_sequence", [])

    if not sequence:

        return await back_to_subcategory(
            update,
            context,
        )

    # Go to final dynamic field
    draft["_field_index"] = max(
        0,
        len(sequence) - 1,
    )

    return await ask_current_field(
        update,
        context,
    )


async def back_to_product(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = get_draft(context)

    draft["productName"] = ""
    draft["name"] = ""

    return await ask_product_name(
        update,
        context,
    )


async def back_to_price(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    return await ask_price(
        update,
        context,
    )


async def cancel(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    if update.callback_query:

        await update.callback_query.answer()

        await update.callback_query.edit_message_text(
            "❌ *Listing cancelled.*\n\n"
            "No listing was submitted.",
            parse_mode="Markdown",
        )

    elif update.message:

        context.user_data.pop("listing_draft", None)
        if (update.message.text or "").strip().split("@", 1)[0].lower() == "/cancel":
            await handle_agent_message(update, context)
        else:
            await update.message.reply_text("❌ Listing cancelled.")

    context.user_data.pop(
        "listing_draft",
        None,
    )

    return ConversationHandler.END


# ============================================================
# TEXT ROUTER
# ============================================================

async def text_router(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    draft = context.user_data.get(
        "listing_draft"
    )

    if not draft:
        return await handle_agent_message(update, context)

    # --------------------------------------------------------
    # EDIT PRODUCT NAME
    # --------------------------------------------------------

    if draft.get("_editing_product_name"):

        return await edit_product_input(
            update,
            context,
        )

    # --------------------------------------------------------
    # CUSTOM FIELD
    # --------------------------------------------------------

    if draft.get("_waiting_custom_field"):

        return await field_text_input(
            update,
            context,
        )

    # --------------------------------------------------------
    # DYNAMIC FIELD
    # --------------------------------------------------------

    sequence = draft.get(
        "_field_sequence",
        [],
    )

    index = draft.get(
        "_field_index",
        0,
    )

    if index < len(sequence):

        field = sequence[index]

        if field["type"] == "text":

            return await field_text_input(
                update,
                context,
            )

    # --------------------------------------------------------
    # PRODUCT NAME
    # --------------------------------------------------------

    if not draft.get("productName"):

        return await product_name_input(
            update,
            context,
        )

    return await update.message.reply_text(
        "Please use the buttons provided or continue "
        "with the current step."
    )


async def handle_agent_message(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):
    """Forward ordinary seller chat messages to the Node AI agent."""
    message = update.effective_message
    if not message or not update.effective_chat or not update.effective_user:
        return ConversationHandler.END

    if not BACKEND_SECRET:
        await message.reply_text("The seller assistant is temporarily unavailable. Please try again later.")
        logger.error("BACKEND_SECRET is not configured; cannot forward Telegram chat to Node agent")
        return ConversationHandler.END

    payload = {
        "message": {
            "message_id": message.message_id,
            "chat": {"id": update.effective_chat.id},
            "from": {
                "id": update.effective_user.id,
                "username": update.effective_user.username,
                "first_name": update.effective_user.first_name,
                "last_name": update.effective_user.last_name,
            },
            "text": message.text,
            "caption": message.caption,
            "photo": [photo.to_dict() for photo in (message.photo or [])],
            "video": message.video.to_dict() if message.video else None,
        },
        "update": {"update_id": update.update_id},
    }

    try:
        response = await asyncio.to_thread(
            requests.post,
            f"{BACKEND_URL}/api/telegram/agent-message",
            json=payload,
            headers={"x-backend-secret": BACKEND_SECRET},
            timeout=REQUEST_TIMEOUT,
        )
        response.raise_for_status()
    except Exception as exc:
        logger.exception("Could not forward Telegram message to Node agent: %s", exc)
        await message.reply_text("I couldn't process that message right now. Please try again.")

    return ConversationHandler.END


# ============================================================
# CALLBACK ROUTER
# ============================================================

async def callback_router(
    update: Update,
    context: ContextTypes.DEFAULT_TYPE,
):

    user = update.effective_user
    if not user or not await telegram_user_is_linked(user.id):
        if update.callback_query:
            await update.callback_query.answer("Connect your Koombo seller account first.", show_alert=True)
        return ConversationHandler.END

    query = update.callback_query

    data = query.data or ""

    # Main menu
    if data == "menu:sell":
        return await sell(
            update,
            context,
        )

    # Category
    if data.startswith("category:"):
        return await category_selected(
            update,
            context,
        )

    # Subcategory
    if data.startswith("subcategory:"):
        return await subcategory_selected(
            update,
            context,
        )

    # Field button
    if data.startswith("field:"):
        return await field_button_selected(
            update,
            context,
        )

    # Media
    if data == "media:done":
        return await media_done(
            update,
            context,
        )

    # Preview
    if data == "preview:edit":
        return await edit_menu(
            update,
            context,
        )

    if data == "preview:submit":
        return await submit_listing(
            update,
            context,
        )

    # Edit
    if data == "edit:product":
        return await edit_product(
            update,
            context,
        )

    if data == "edit:price":
        return await edit_price(
            update,
            context,
        )

    if data == "edit:description":
        return await edit_description(
            update,
            context,
        )

    if data == "edit:media":
        return await edit_media(
            update,
            context,
        )

    if data == "edit:preview":
        return await show_preview(
            update,
            context,
        )

    # Navigation
    if data == "nav:cancel":
        return await cancel(
            update,
            context,
        )

    if data == "nav:category":
        return await back_to_category(
            update,
            context,
        )

    if data == "nav:subcategory":
        return await back_to_subcategory(
            update,
            context,
        )

    if data == "nav:dynamic":
        return await back_to_dynamic(
            update,
            context,
        )

    if data == "nav:product":
        return await back_to_product(
            update,
            context,
        )

    if data == "nav:price":
        return await back_to_price(
            update,
            context,
        )

    if data == "field:back":
        return await field_back(
            update,
            context,
        )

    await query.answer(
        "Unknown action.",
        show_alert=True,
    )

    return PREVIEW


# ============================================================
# SEND / EDIT HELPER
# ============================================================

async def send_or_edit(
    update: Update,
    text: str,
    parse_mode: Optional[str] = None,
    reply_markup: Optional[InlineKeyboardMarkup] = None,
):

    if update.callback_query:

        try:

            await update.callback_query.edit_message_text(
                text,
                parse_mode=parse_mode,
                reply_markup=reply_markup,
            )

            return

        except Exception as exc:

            logger.warning(
                "Could not edit Telegram message: %s",
                exc,
            )

            await update.callback_query.message.reply_text(
                text,
                parse_mode=parse_mode,
                reply_markup=reply_markup,
            )

            return

    if update.message:

        await update.message.reply_text(
            text,
            parse_mode=parse_mode,
            reply_markup=reply_markup,
        )


# ============================================================
# ERROR HANDLER
# ============================================================

async def error_handler(
    update: object,
    context: ContextTypes.DEFAULT_TYPE,
):

    logger.exception(
        "Unhandled Telegram bot error",
        exc_info=context.error,
    )

    try:

        if isinstance(update, Update):

            if update.callback_query:

                await update.callback_query.answer(
                    "Something went wrong. Please try again.",
                    show_alert=True,
                )

            elif update.message:

                await update.message.reply_text(
                    "❌ Something went wrong.\n"
                    "Please use /start to try again."
                )

    except Exception:

        pass


# ============================================================
# APPLICATION
# ============================================================

def build_application() -> Application:

    if not BOT_TOKEN:

        raise RuntimeError(
            "BOT_TOKEN is missing from environment variables."
        )

    application = (
        ApplicationBuilder()
        .token(BOT_TOKEN)
        .build()
    )

    conversation = ConversationHandler(
        entry_points=[
            CommandHandler(
                "start",
                start,
            ),

            CommandHandler(
                "sell",
                sell,
            ),

            CallbackQueryHandler(
                sell,
                pattern=r"^menu:sell$",
            ),
        ],

        states={

            CATEGORY: [
                CallbackQueryHandler(
                    category_selected,
                    pattern=r"^category:",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),
            ],

            SUBCATEGORY: [
                CallbackQueryHandler(
                    subcategory_selected,
                    pattern=r"^subcategory:",
                ),

                CallbackQueryHandler(
                    back_to_category,
                    pattern=r"^nav:category$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),
            ],

            FIELD: [

                CallbackQueryHandler(
                    field_button_selected,
                    pattern=r"^field:(?!back$)",
                ),

                CallbackQueryHandler(
                    field_back,
                    pattern=r"^field:back$",
                ),

                CallbackQueryHandler(
                    back_to_subcategory,
                    pattern=r"^nav:subcategory$",
                ),

                CallbackQueryHandler(
                    back_to_dynamic,
                    pattern=r"^nav:dynamic$",
                ),

                CallbackQueryHandler(
                    edit_menu,
                    pattern=r"^edit:preview$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),

                MessageHandler(
                    filters.TEXT & ~filters.COMMAND,
                    text_router,
                ),
            ],

            PRICE: [

                CallbackQueryHandler(
                    back_to_product,
                    pattern=r"^nav:product$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),

                MessageHandler(
                    filters.TEXT & ~filters.COMMAND,
                    price_input,
                ),
            ],

            DESCRIPTION: [

                CallbackQueryHandler(
                    back_to_price,
                    pattern=r"^nav:price$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),

                MessageHandler(
                    filters.TEXT & ~filters.COMMAND,
                    description_input,
                ),
            ],

            MEDIA: [

                CallbackQueryHandler(
                    media_done,
                    pattern=r"^media:done$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),

                MessageHandler(
                    filters.PHOTO,
                    handle_photo,
                ),

                MessageHandler(
                    filters.VIDEO,
                    handle_video,
                ),
            ],

            PREVIEW: [

                CallbackQueryHandler(
                    submit_listing,
                    pattern=r"^preview:submit$",
                ),

                CallbackQueryHandler(
                    edit_menu,
                    pattern=r"^preview:edit$",
                ),

                CallbackQueryHandler(
                    show_preview,
                    pattern=r"^edit:preview$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),
            ],

            EDIT_MENU: [

                CallbackQueryHandler(
                    edit_product,
                    pattern=r"^edit:product$",
                ),

                CallbackQueryHandler(
                    edit_price,
                    pattern=r"^edit:price$",
                ),

                CallbackQueryHandler(
                    edit_description,
                    pattern=r"^edit:description$",
                ),

                CallbackQueryHandler(
                    edit_media,
                    pattern=r"^edit:media$",
                ),

                CallbackQueryHandler(
                    show_preview,
                    pattern=r"^edit:preview$",
                ),

                CallbackQueryHandler(
                    cancel,
                    pattern=r"^nav:cancel$",
                ),
            ],
        },

        fallbacks=[
            CommandHandler(
                "start",
                start,
            ),

            CommandHandler(
                "cancel",
                cancel,
            ),

            CallbackQueryHandler(
                cancel,
                pattern=r"^nav:cancel$",
            ),
        ],

        allow_reentry=True,
    )

    application.add_handler(
        conversation
    )

    application.add_handler(CommandHandler("confirm", handle_agent_message))
    application.add_handler(CommandHandler("addproduct", handle_agent_message))
    application.add_handler(CommandHandler("cancel", handle_agent_message))

    # Catch ordinary chat messages outside an active listing conversation.
    application.add_handler(
        MessageHandler(
            (filters.TEXT | filters.PHOTO | filters.VIDEO) & ~filters.COMMAND,
            handle_agent_message,
        )
    )

    application.add_error_handler(
        error_handler
    )

    return application


# ============================================================
# MAIN
# ============================================================

def main():

    ensure_webhook_dependencies()

    if not BOT_TOKEN:
        raise RuntimeError(
            "BOT_TOKEN is not set. Add BOT_TOKEN to the environment or .env before starting the bot."
        )

    logger.info("=" * 70)
    logger.info("Starting Koombo Telegram Seller Bot")
    logger.info("=" * 70)
    logger.info("Python executable: %s", sys.executable)
    logger.info("Python version: %s", sys.version.replace("\n", " "))
    logger.info("Backend URL: %s", BACKEND_URL)
    logger.info("Listing endpoint: %s", LISTING_CREATE_ENDPOINT)
    logger.info("Max images: %s", MAX_IMAGES)
    logger.info("Max videos: %s", MAX_VIDEOS)

    application = build_application()

    try:
        bot_info = asyncio.run(application.bot.get_me())
        logger.info("Telegram bot username: @%s", bot_info.username)
    except Exception as exc:  # pragma: no cover - startup guard
        raise RuntimeError(
            "Telegram API authentication failed. Verify BOT_TOKEN and the Telegram bot permissions."
        ) from exc

    # Only one process may own Telegram updates. Do not let this legacy
    # Python entry point silently steal the webhook from the Node poller.
    if TELEGRAM_USE_POLLER:
        raise RuntimeError("Python Telegram bot is disabled while TELEGRAM_USE_POLLER=true; run the Node backend as the sole bot owner.")

    if not PYTHON_TELEGRAM_BOT_WEBHOOK:
        raise RuntimeError("Python Telegram bot is disabled. Set PYTHON_TELEGRAM_BOT_WEBHOOK=true to run its webhook mode.")

    if not WEBHOOK_BASE_URL:
        raise RuntimeError("WEBHOOK_BASE_URL is required when PYTHON_TELEGRAM_BOT_WEBHOOK=true.")
    if not WEBHOOK_SECRET:
        raise RuntimeError("TELEGRAM_WEBHOOK_SECRET is required when PYTHON_TELEGRAM_BOT_WEBHOOK=true.")

    # --------------------------------------------------------
    # WEBHOOK MODE
    # --------------------------------------------------------

    if PYTHON_TELEGRAM_BOT_WEBHOOK:

        webhook_url = f"{WEBHOOK_BASE_URL.rstrip('/')}{WEBHOOK_PATH}"

        logger.info("Running in WEBHOOK mode")
        logger.info("Webhook URL: %s", webhook_url)
        logger.info("Webhook path: %s", WEBHOOK_PATH)
        logger.info("Backend URL: %s", BACKEND_URL)

        application.run_webhook(
            listen="0.0.0.0",
            port=int(
                os.getenv(
                    "PORT",
                    "8080",
                )
            ),
            url_path=WEBHOOK_PATH.lstrip("/"),
            webhook_url=webhook_url,
            secret_token=(
                WEBHOOK_SECRET
                if WEBHOOK_SECRET
                else None
            ),
            drop_pending_updates=True,
        )

    # --------------------------------------------------------
    # POLLING MODE
    # --------------------------------------------------------

    else:

        logger.info("Running in POLLING mode")
        logger.info("Starting Telegram polling...")

        application.run_polling(
            drop_pending_updates=True,
        )


if __name__ == "__main__":
    main()
