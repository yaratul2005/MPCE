from fastapi import FastAPI, APIRouter, HTTPException, Depends, WebSocket, WebSocketDisconnect, Request
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
from pathlib import Path
from pydantic import BaseModel, Field, ConfigDict
from typing import List, Optional, Dict, Any
import uuid
from datetime import datetime, timezone, timedelta
import jwt
import bcrypt
import json
import asyncio
from emergentintegrations.llm.chat import LlmChat, UserMessage
from emergentintegrations.payments.stripe.checkout import StripeCheckout, CheckoutSessionResponse, CheckoutStatusResponse, CheckoutSessionRequest

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')

# MongoDB connection
mongo_url = os.environ['MONGO_URL']
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ['DB_NAME']]

# Config
JWT_SECRET = os.environ.get('JWT_SECRET', 'talknow_secret_key_2025')
EMERGENT_LLM_KEY = os.environ.get('EMERGENT_LLM_KEY')
STRIPE_API_KEY = os.environ.get('STRIPE_API_KEY')

# Create the main app
app = FastAPI(title="TalkNow API")
api_router = APIRouter(prefix="/api")

# Configure logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)

# ==================== MODELS ====================

class UserCreate(BaseModel):
    email: str
    password: str
    username: Optional[str] = None

class UserLogin(BaseModel):
    email: str
    password: str

class UserProfile(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    email: str
    username: str
    is_premium: bool = False
    premium_tier: Optional[str] = None
    interests: List[str] = []
    total_chats: int = 0
    reports_received: int = 0
    is_banned: bool = False
    created_at: str

class AnonymousToken(BaseModel):
    token: str
    session_id: str
    created_at: str

class ChatSession(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    user1_id: str
    user2_id: str
    user1_anonymous: bool = True
    user2_anonymous: bool = True
    status: str = "active"
    started_at: str
    ended_at: Optional[str] = None
    chat_type: str = "text"

class ChatMessage(BaseModel):
    session_id: str
    sender_id: str
    content: str
    message_type: str = "text"
    is_flagged: bool = False
    moderation_score: Optional[float] = None

class ReportCreate(BaseModel):
    session_id: str
    reported_user_id: str
    reason: str
    description: Optional[str] = None

class ModerationResult(BaseModel):
    is_safe: bool
    confidence: float
    categories: Dict[str, float]
    action: str

class PaymentTransaction(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    user_id: Optional[str] = None
    session_id: str
    amount: float
    currency: str
    status: str
    package_id: str
    created_at: str
    updated_at: str

# ==================== AUTH HELPERS ====================

def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()

def verify_password(password: str, hashed: str) -> bool:
    return bcrypt.checkpw(password.encode(), hashed.encode())

def create_jwt_token(user_id: str, is_anonymous: bool = False) -> str:
    payload = {
        "user_id": user_id,
        "is_anonymous": is_anonymous,
        "exp": datetime.now(timezone.utc) + timedelta(days=7)
    }
    return jwt.encode(payload, JWT_SECRET, algorithm="HS256")

def decode_jwt_token(token: str) -> Dict[str, Any]:
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=["HS256"])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token expired")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Invalid token")

async def get_current_user(request: Request) -> Optional[Dict]:
    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        return None
    token = auth_header.split(" ")[1]
    payload = decode_jwt_token(token)
    return payload

# ==================== AI MODERATION ====================

async def moderate_content(content: str) -> ModerationResult:
    """Use GPT-5.2 to moderate chat content"""
    try:
        chat = LlmChat(
            api_key=EMERGENT_LLM_KEY,
            session_id=f"mod-{uuid.uuid4()}",
            system_message="""You are a content moderation AI. Analyze the message for:
- Toxicity (harassment, hate speech)
- Sexual content
- Violence
- Spam/scam
- Personal info sharing

Respond ONLY with valid JSON:
{"is_safe": true/false, "confidence": 0.0-1.0, "categories": {"toxicity": 0.0-1.0, "sexual": 0.0-1.0, "violence": 0.0-1.0, "spam": 0.0-1.0}, "action": "allow/warn/block"}"""
        ).with_model("openai", "gpt-5.2")
        
        message = UserMessage(text=f"Moderate this message: {content}")
        response = await chat.send_message(message)
        
        # Parse JSON response
        result = json.loads(response)
        return ModerationResult(**result)
    except Exception as e:
        logger.error(f"Moderation error: {e}")
        return ModerationResult(is_safe=True, confidence=0.5, categories={}, action="allow")

# ==================== MATCHMAKING ====================

# In-memory matchmaking queue
matchmaking_queue: Dict[str, Dict] = {}
active_sessions: Dict[str, Dict] = {}
websocket_connections: Dict[str, WebSocket] = {}

class MatchmakingManager:
    def __init__(self):
        self.queue: Dict[str, Dict] = {}
        self.lock = asyncio.Lock()
    
    async def add_to_queue(self, user_id: str, interests: List[str] = [], prefer_video: bool = False, is_premium: bool = False):
        async with self.lock:
            self.queue[user_id] = {
                "user_id": user_id,
                "interests": interests,
                "prefer_video": prefer_video,
                "is_premium": is_premium,
                "joined_at": datetime.now(timezone.utc).isoformat()
            }
    
    async def remove_from_queue(self, user_id: str):
        async with self.lock:
            if user_id in self.queue:
                del self.queue[user_id]
    
    async def find_match(self, user_id: str) -> Optional[str]:
        async with self.lock:
            if user_id not in self.queue:
                return None
            
            user_data = self.queue[user_id]
            best_match = None
            best_score = -1
            
            for other_id, other_data in self.queue.items():
                if other_id == user_id:
                    continue
                
                # Calculate match score based on interests
                score = 0
                common_interests = set(user_data["interests"]) & set(other_data["interests"])
                score += len(common_interests) * 10
                
                # Prefer same chat type
                if user_data["prefer_video"] == other_data["prefer_video"]:
                    score += 5
                
                # Premium users get priority
                if other_data["is_premium"]:
                    score += 3
                
                if score > best_score:
                    best_score = score
                    best_match = other_id
            
            return best_match

matchmaking_manager = MatchmakingManager()

# ==================== AUTH ROUTES ====================

@api_router.post("/auth/register")
async def register(user: UserCreate):
    # Check if email exists
    existing = await db.users.find_one({"email": user.email})
    if existing:
        raise HTTPException(status_code=400, detail="Email already registered")
    
    user_id = str(uuid.uuid4())
    user_doc = {
        "id": user_id,
        "email": user.email,
        "username": user.username or user.email.split("@")[0],
        "password_hash": hash_password(user.password),
        "is_premium": False,
        "premium_tier": None,
        "interests": [],
        "total_chats": 0,
        "reports_received": 0,
        "is_banned": False,
        "created_at": datetime.now(timezone.utc).isoformat()
    }
    await db.users.insert_one(user_doc)
    
    token = create_jwt_token(user_id)
    return {"token": token, "user": UserProfile(**user_doc)}

@api_router.post("/auth/login")
async def login(credentials: UserLogin):
    user = await db.users.find_one({"email": credentials.email}, {"_id": 0})
    if not user or not verify_password(credentials.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    
    if user.get("is_banned"):
        raise HTTPException(status_code=403, detail="Account banned")
    
    token = create_jwt_token(user["id"])
    return {"token": token, "user": UserProfile(**user)}

@api_router.post("/auth/anonymous")
async def create_anonymous_session():
    session_id = str(uuid.uuid4())
    token = create_jwt_token(session_id, is_anonymous=True)
    
    return AnonymousToken(
        token=token,
        session_id=session_id,
        created_at=datetime.now(timezone.utc).isoformat()
    )

@api_router.get("/auth/me")
async def get_me(user: Dict = Depends(get_current_user)):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    if user.get("is_anonymous"):
        return {"is_anonymous": True, "session_id": user["user_id"]}
    
    user_doc = await db.users.find_one({"id": user["user_id"]}, {"_id": 0, "password_hash": 0})
    if not user_doc:
        raise HTTPException(status_code=404, detail="User not found")
    
    return UserProfile(**user_doc)

# ==================== PROFILE ROUTES ====================

@api_router.put("/profile/interests")
async def update_interests(interests: List[str], user: Dict = Depends(get_current_user)):
    if not user or user.get("is_anonymous"):
        raise HTTPException(status_code=401, detail="Must be logged in")
    
    await db.users.update_one(
        {"id": user["user_id"]},
        {"$set": {"interests": interests[:10]}}  # Max 10 interests
    )
    return {"success": True}

# ==================== CHAT ROUTES ====================

@api_router.post("/chat/join-queue")
async def join_queue(
    interests: List[str] = [],
    prefer_video: bool = False,
    user: Dict = Depends(get_current_user)
):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    user_id = user["user_id"]
    is_premium = False
    
    if not user.get("is_anonymous"):
        user_doc = await db.users.find_one({"id": user_id}, {"_id": 0})
        if user_doc:
            is_premium = user_doc.get("is_premium", False)
    
    await matchmaking_manager.add_to_queue(user_id, interests, prefer_video, is_premium)
    
    return {"status": "queued", "user_id": user_id}

@api_router.post("/chat/leave-queue")
async def leave_queue(user: Dict = Depends(get_current_user)):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    await matchmaking_manager.remove_from_queue(user["user_id"])
    return {"status": "left"}

@api_router.get("/chat/queue-status")
async def queue_status(user: Dict = Depends(get_current_user)):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    queue_count = len(matchmaking_manager.queue)
    in_queue = user["user_id"] in matchmaking_manager.queue
    
    return {"queue_count": queue_count, "in_queue": in_queue}

@api_router.post("/chat/moderate")
async def moderate_message(message: ChatMessage):
    result = await moderate_content(message.content)
    
    # Log moderation result
    await db.moderation_logs.insert_one({
        "id": str(uuid.uuid4()),
        "session_id": message.session_id,
        "sender_id": message.sender_id,
        "content_preview": message.content[:100],
        "result": result.model_dump(),
        "created_at": datetime.now(timezone.utc).isoformat()
    })
    
    return result

# ==================== REPORT ROUTES ====================

@api_router.post("/report")
async def create_report(report: ReportCreate, user: Dict = Depends(get_current_user)):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    report_doc = {
        "id": str(uuid.uuid4()),
        "reporter_id": user["user_id"],
        "reported_user_id": report.reported_user_id,
        "session_id": report.session_id,
        "reason": report.reason,
        "description": report.description,
        "status": "pending",
        "created_at": datetime.now(timezone.utc).isoformat()
    }
    await db.reports.insert_one(report_doc)
    
    # Increment reports count for user
    await db.users.update_one(
        {"id": report.reported_user_id},
        {"$inc": {"reports_received": 1}}
    )
    
    return {"success": True, "report_id": report_doc["id"]}

# ==================== PAYMENT ROUTES ====================

PREMIUM_PACKAGES = {
    "basic": {"price": 9.99, "name": "Basic Premium", "features": ["priority_matching", "no_ads"]},
    "pro": {"price": 19.99, "name": "Pro Premium", "features": ["priority_matching", "no_ads", "hd_video", "reconnect_history"]},
    "vip": {"price": 49.99, "name": "VIP Premium", "features": ["priority_matching", "no_ads", "hd_video", "reconnect_history", "verified_badge", "interest_filters"]}
}

@api_router.post("/payments/checkout")
async def create_checkout(
    request: Request,
    package_id: str,
    user: Dict = Depends(get_current_user)
):
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    
    if package_id not in PREMIUM_PACKAGES:
        raise HTTPException(status_code=400, detail="Invalid package")
    
    package = PREMIUM_PACKAGES[package_id]
    
    # Get origin from request
    origin = request.headers.get("origin", request.headers.get("referer", ""))
    if not origin:
        origin = str(request.base_url).rstrip("/")
    
    success_url = f"{origin}/payment-success?session_id={{CHECKOUT_SESSION_ID}}"
    cancel_url = f"{origin}/premium"
    
    webhook_url = f"{str(request.base_url).rstrip('/')}/api/webhook/stripe"
    
    stripe_checkout = StripeCheckout(api_key=STRIPE_API_KEY, webhook_url=webhook_url)
    
    checkout_request = CheckoutSessionRequest(
        amount=float(package["price"]),
        currency="usd",
        success_url=success_url,
        cancel_url=cancel_url,
        metadata={
            "user_id": user["user_id"],
            "package_id": package_id,
            "is_anonymous": str(user.get("is_anonymous", False))
        }
    )
    
    session = await stripe_checkout.create_checkout_session(checkout_request)
    
    # Create payment transaction record
    transaction_doc = {
        "id": str(uuid.uuid4()),
        "user_id": user["user_id"] if not user.get("is_anonymous") else None,
        "session_id": session.session_id,
        "amount": float(package["price"]),
        "currency": "usd",
        "status": "pending",
        "payment_status": "initiated",
        "package_id": package_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "updated_at": datetime.now(timezone.utc).isoformat()
    }
    await db.payment_transactions.insert_one(transaction_doc)
    
    return {"url": session.url, "session_id": session.session_id}

@api_router.get("/payments/status/{session_id}")
async def get_payment_status(session_id: str, request: Request):
    webhook_url = f"{str(request.base_url).rstrip('/')}/api/webhook/stripe"
    stripe_checkout = StripeCheckout(api_key=STRIPE_API_KEY, webhook_url=webhook_url)
    
    status = await stripe_checkout.get_checkout_status(session_id)
    
    # Update transaction in database
    transaction = await db.payment_transactions.find_one({"session_id": session_id}, {"_id": 0})
    
    if transaction and transaction.get("payment_status") != "paid":
        new_status = "completed" if status.payment_status == "paid" else status.status
        await db.payment_transactions.update_one(
            {"session_id": session_id},
            {"$set": {
                "status": new_status,
                "payment_status": status.payment_status,
                "updated_at": datetime.now(timezone.utc).isoformat()
            }}
        )
        
        # Activate premium if paid
        if status.payment_status == "paid" and status.metadata:
            user_id = status.metadata.get("user_id")
            package_id = status.metadata.get("package_id")
            
            if user_id and not status.metadata.get("is_anonymous") == "True":
                await db.users.update_one(
                    {"id": user_id},
                    {"$set": {
                        "is_premium": True,
                        "premium_tier": package_id,
                        "premium_activated_at": datetime.now(timezone.utc).isoformat()
                    }}
                )
    
    return {
        "status": status.status,
        "payment_status": status.payment_status,
        "amount_total": status.amount_total,
        "currency": status.currency
    }

@api_router.post("/webhook/stripe")
async def stripe_webhook(request: Request):
    body = await request.body()
    signature = request.headers.get("Stripe-Signature")
    
    webhook_url = f"{str(request.base_url).rstrip('/')}/api/webhook/stripe"
    stripe_checkout = StripeCheckout(api_key=STRIPE_API_KEY, webhook_url=webhook_url)
    
    try:
        webhook_response = await stripe_checkout.handle_webhook(body, signature)
        
        if webhook_response.payment_status == "paid":
            await db.payment_transactions.update_one(
                {"session_id": webhook_response.session_id},
                {"$set": {
                    "status": "completed",
                    "payment_status": "paid",
                    "updated_at": datetime.now(timezone.utc).isoformat()
                }}
            )
        
        return {"received": True}
    except Exception as e:
        logger.error(f"Webhook error: {e}")
        return {"received": True}

@api_router.get("/packages")
async def get_packages():
    return PREMIUM_PACKAGES

# ==================== ADMIN ROUTES ====================

@api_router.get("/admin/stats")
async def get_admin_stats(user: Dict = Depends(get_current_user)):
    # In production, check if user is admin
    
    total_users = await db.users.count_documents({})
    premium_users = await db.users.count_documents({"is_premium": True})
    total_sessions = await db.chat_sessions.count_documents({})
    active_queue = len(matchmaking_manager.queue)
    pending_reports = await db.reports.count_documents({"status": "pending"})
    total_revenue = 0
    
    # Calculate revenue
    paid_transactions = await db.payment_transactions.find({"payment_status": "paid"}, {"_id": 0}).to_list(1000)
    total_revenue = sum(t.get("amount", 0) for t in paid_transactions)
    
    # Get recent moderation stats
    recent_flags = await db.moderation_logs.count_documents({
        "result.is_safe": False
    })
    
    return {
        "total_users": total_users,
        "premium_users": premium_users,
        "total_sessions": total_sessions,
        "active_queue": active_queue,
        "pending_reports": pending_reports,
        "total_revenue": total_revenue,
        "flagged_content": recent_flags,
        "online_now": len(websocket_connections)
    }

@api_router.get("/admin/reports")
async def get_reports(status: str = "pending", limit: int = 50):
    reports = await db.reports.find({"status": status}, {"_id": 0}).sort("created_at", -1).to_list(limit)
    return reports

@api_router.post("/admin/reports/{report_id}/resolve")
async def resolve_report(report_id: str, action: str, notes: str = ""):
    # action: dismiss, warn, ban
    report = await db.reports.find_one({"id": report_id}, {"_id": 0})
    if not report:
        raise HTTPException(status_code=404, detail="Report not found")
    
    await db.reports.update_one(
        {"id": report_id},
        {"$set": {
            "status": "resolved",
            "resolution_action": action,
            "resolution_notes": notes,
            "resolved_at": datetime.now(timezone.utc).isoformat()
        }}
    )
    
    if action == "ban":
        await db.users.update_one(
            {"id": report["reported_user_id"]},
            {"$set": {"is_banned": True}}
        )
    
    return {"success": True}

@api_router.get("/admin/moderation-logs")
async def get_moderation_logs(limit: int = 100):
    logs = await db.moderation_logs.find({}, {"_id": 0}).sort("created_at", -1).to_list(limit)
    return logs

# ==================== WEBSOCKET SIGNALING ====================

@app.websocket("/ws/{user_id}")
async def websocket_endpoint(websocket: WebSocket, user_id: str):
    await websocket.accept()
    websocket_connections[user_id] = websocket
    logger.info(f"WebSocket connected: {user_id}")
    
    try:
        while True:
            data = await websocket.receive_text()
            message = json.loads(data)
            
            if message["type"] == "find_match":
                interests = message.get("interests", [])
                prefer_video = message.get("prefer_video", False)
                
                await matchmaking_manager.add_to_queue(user_id, interests, prefer_video)
                
                # Try to find a match
                match_id = await matchmaking_manager.find_match(user_id)
                
                if match_id:
                    # Create session
                    session_id = str(uuid.uuid4())
                    session_doc = {
                        "id": session_id,
                        "user1_id": user_id,
                        "user2_id": match_id,
                        "status": "active",
                        "chat_type": "video" if prefer_video else "text",
                        "started_at": datetime.now(timezone.utc).isoformat()
                    }
                    await db.chat_sessions.insert_one(session_doc)
                    
                    # Remove both from queue
                    await matchmaking_manager.remove_from_queue(user_id)
                    await matchmaking_manager.remove_from_queue(match_id)
                    
                    active_sessions[session_id] = {"user1": user_id, "user2": match_id}
                    
                    # Notify both users
                    match_message = json.dumps({
                        "type": "matched",
                        "session_id": session_id,
                        "partner_id": match_id,
                        "chat_type": session_doc["chat_type"]
                    })
                    await websocket.send_text(match_message)
                    
                    if match_id in websocket_connections:
                        partner_message = json.dumps({
                            "type": "matched",
                            "session_id": session_id,
                            "partner_id": user_id,
                            "chat_type": session_doc["chat_type"]
                        })
                        await websocket_connections[match_id].send_text(partner_message)
                else:
                    await websocket.send_text(json.dumps({"type": "waiting", "queue_size": len(matchmaking_manager.queue)}))
            
            elif message["type"] == "offer" or message["type"] == "answer" or message["type"] == "ice-candidate":
                # WebRTC signaling - forward to partner
                partner_id = message.get("partner_id")
                if partner_id and partner_id in websocket_connections:
                    forward_message = json.dumps({
                        "type": message["type"],
                        "data": message.get("data"),
                        "from": user_id
                    })
                    await websocket_connections[partner_id].send_text(forward_message)
            
            elif message["type"] == "chat_message":
                # Text chat message with moderation
                session_id = message.get("session_id")
                content = message.get("content", "")
                partner_id = message.get("partner_id")
                
                # Moderate content
                moderation = await moderate_content(content)
                
                if moderation.action == "block":
                    await websocket.send_text(json.dumps({
                        "type": "message_blocked",
                        "reason": "Content violates guidelines"
                    }))
                else:
                    # Store message
                    msg_doc = {
                        "id": str(uuid.uuid4()),
                        "session_id": session_id,
                        "sender_id": user_id,
                        "content": content,
                        "is_flagged": not moderation.is_safe,
                        "moderation_score": moderation.confidence,
                        "created_at": datetime.now(timezone.utc).isoformat()
                    }
                    await db.chat_messages.insert_one(msg_doc)
                    
                    # Forward to partner
                    if partner_id and partner_id in websocket_connections:
                        await websocket_connections[partner_id].send_text(json.dumps({
                            "type": "chat_message",
                            "content": content,
                            "from": user_id,
                            "is_warned": moderation.action == "warn"
                        }))
            
            elif message["type"] == "skip" or message["type"] == "disconnect":
                session_id = message.get("session_id")
                partner_id = message.get("partner_id")
                
                # End session
                if session_id:
                    await db.chat_sessions.update_one(
                        {"id": session_id},
                        {"$set": {
                            "status": "ended",
                            "ended_at": datetime.now(timezone.utc).isoformat()
                        }}
                    )
                    
                    if session_id in active_sessions:
                        del active_sessions[session_id]
                
                # Notify partner
                if partner_id and partner_id in websocket_connections:
                    await websocket_connections[partner_id].send_text(json.dumps({
                        "type": "partner_disconnected"
                    }))
                
                # Re-add to queue if skipping
                if message["type"] == "skip":
                    await websocket.send_text(json.dumps({"type": "ready_to_match"}))
    
    except WebSocketDisconnect:
        logger.info(f"WebSocket disconnected: {user_id}")
    except Exception as e:
        logger.error(f"WebSocket error for {user_id}: {e}")
    finally:
        if user_id in websocket_connections:
            del websocket_connections[user_id]
        await matchmaking_manager.remove_from_queue(user_id)

# ==================== BASIC ROUTES ====================

@api_router.get("/")
async def root():
    return {"message": "TalkNow API v1.0", "status": "running"}

@api_router.get("/health")
async def health():
    return {"status": "healthy", "timestamp": datetime.now(timezone.utc).isoformat()}

# Include the router
app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=os.environ.get('CORS_ORIGINS', '*').split(','),
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()
