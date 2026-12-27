const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const WebSocket = require("ws");
const mqtt = require("mqtt");
const { Pool } = require("pg");

const app = express();
app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: false, limit: "8kb" }));

const RAW_BOT_TOKEN = String(process.env.BOT_TOKEN || "").trim();
const BOT_TOKEN = RAW_BOT_TOKEN || undefined;
if (!BOT_TOKEN) {
  console.warn("⚠️ BOT_TOKEN is missing in environment variables.");
} else if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(BOT_TOKEN)) {
  console.warn("⚠️ BOT_TOKEN format looks unusual. Verify it matches @BotFather without spaces or prefixes.");
}
const RAW_CHAT_ID = String(process.env.CHAT_ID || "@Kora_7_9").trim();
const CHAT_ID = (/^-?\d+$/.test(RAW_CHAT_ID) || RAW_CHAT_ID.startsWith("@")) ? RAW_CHAT_ID : `@${RAW_CHAT_ID}`;
const BOT_USERNAME = process.env.BOT_USERNAME || "O_yi_op_bot";
const GROUP_URL = process.env.GROUP_URL || "https://t.me/Kora_7_9";
const ADMIN_CONTACT_URL = process.env.ADMIN_CONTACT_URL || `https://t.me/${BOT_USERNAME}`;
const ADMIN_USER_ID = process.env.ADMIN_USER_ID ? Number(process.env.ADMIN_USER_ID) : null;
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || "";
const WEBAPP_URL = process.env.WEBAPP_URL || (APP_URL ? `${APP_URL.replace(/\/$/, "")}/index.html` : `https://t.me/${BOT_USERNAME}?startapp=play`);
const ALLOWED_STAKES = new Set([6, 12, 15, 20, 25, 40, 50, 100]);
const STARTING_POINTS = 6;
const DB_PATH = path.join(__dirname, "db.json");
const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();
const dbPool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  // Render PostgreSQL connections use TLS. Do not log the connection string.
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;
let saveQueue = Promise.resolve();

const recentChallenges = new Map();
const DEDUP_WINDOW_MS = 25 * 1000;

const challenges = new Map();
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

const userSessions = new Map();

let db = {
  users: {},
  groupBoard: { chatId: null, messageId: null },
  challenges: {},
  weeklyCompetition: null,
  balanceResetVersion: null
};


function verifyTelegramInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== "string" || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    const authDate = Number(params.get("auth_date"));
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash) || !Number.isFinite(authDate)) return null;
    if (Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
    params.delete("hash");
    const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
    const received = Buffer.from(receivedHash, "hex");
    if (received.length !== calculated.length || !crypto.timingSafeEqual(received, calculated)) return null;
    const userRaw = params.get("user");
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    return user && Number.isSafeInteger(Number(user.id)) && Number(user.id) > 0 ? user : null;
  } catch (_) { return null; }
}

const sanitizeUtf8 = (value) => {
  const str = String(value ?? "");
  if (typeof str.toWellFormed === "function") {
    return str.toWellFormed();
  }
  return str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
};

function applyLoadedState(raw) {
  const state = raw && typeof raw === "object" ? raw : {};
  db = {
    ...db,
    ...state,
    users: state.users && typeof state.users === "object" ? state.users : {},
    groupBoard: state.groupBoard && typeof state.groupBoard === "object"
      ? state.groupBoard : { chatId: null, messageId: null },
    challenges: state.challenges && typeof state.challenges === "object" ? state.challenges : {},
    weeklyCompetition: state.weeklyCompetition && typeof state.weeklyCompetition === "object"
      ? state.weeklyCompetition : null
  };
  challenges.clear();
  for (const [code, value] of Object.entries(db.challenges)) {
    if (value && typeof value === "object") challenges.set(code, value);
  }
}

async function initializeDatabase() {
  if (dbPool) {
    await dbPool.query(`
      CREATE TABLE IF NOT EXISTS kora_flick_state (
        id SMALLINT PRIMARY KEY CHECK (id = 1),
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const result = await dbPool.query("SELECT payload FROM kora_flick_state WHERE id = 1");
    if (result.rows.length) {
      applyLoadedState(result.rows[0].payload);
      console.log("Database ready: PostgreSQL state loaded.");
      return;
    }

    // First deployment migration: import db.json only if the PostgreSQL state is empty.
    let initialState = db;
    if (fs.existsSync(DB_PATH)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
        if (legacy && typeof legacy === "object") initialState = legacy;
      } catch (error) {
        throw new Error(`Legacy db.json is invalid; refusing to initialise PostgreSQL: ${error.message}`);
      }
    }
    applyLoadedState(initialState);
    await dbPool.query(
      "INSERT INTO kora_flick_state (id, payload) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING",
      [JSON.stringify(db)]
    );
    console.log("Database ready: initial state created in PostgreSQL.");
    return;
  }

  // Local development fallback only. Render should have DATABASE_URL configured.
  if (fs.existsSync(DB_PATH)) {
    const raw = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    applyLoadedState(raw);
  }
  console.warn("DATABASE_URL is not configured; using local db.json storage.");
}

function saveDb() {
  db.challenges = Object.fromEntries(challenges.entries());
  const snapshot = JSON.stringify(db);

  if (dbPool) {
    saveQueue = saveQueue
      .then(() => dbPool.query(
        `INSERT INTO kora_flick_state (id, payload, updated_at)
         VALUES (1, $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [snapshot]
      ))
      .catch((error) => {
        console.error("PostgreSQL save error:", error.message);
      });
    return saveQueue;
  }

  try {
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), "utf8");
  } catch (error) {
    console.error("DB save error:", error.message);
  }
  return Promise.resolve();
}

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Temporary, password-protected export of the legacy local database.
// Set BACKUP_EXPORT_KEY in Render before using this endpoint, then remove it and
// redeploy immediately after downloading the backup.
app.get("/__backup/export", (req, res) => {
  if (!process.env.BACKUP_EXPORT_KEY) return res.sendStatus(404);
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تصدير نسخة احتياطية</title><body style="font-family: sans-serif;max-width:520px;margin:40px auto;padding:20px"><h2>تصدير نسخة احتياطية من بيانات كورة فليك</h2><p>أدخل مفتاح التصدير الذي أضفته في Render. لا تشاركه مع أحد.</p><form method="post" action="/__backup/export"><input name="backupKey" type="password" required autocomplete="off" style="width:100%;padding:12px;box-sizing:border-box;margin:12px 0"><button style="padding:12px 20px">تنزيل النسخة الاحتياطية</button></form></body></html>`);
});

app.post("/__backup/export", (req, res) => {
  const configured = String(process.env.BACKUP_EXPORT_KEY || "");
  const supplied = String(req.body?.backupKey || "");
  if (!configured || !supplied) return res.sendStatus(404);
  const a = Buffer.from(configured, "utf8");
  const b = Buffer.from(supplied, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).send("مفتاح التصدير غير صحيح.");
  }
  if (!fs.existsSync(DB_PATH)) {
    return res.status(404).send("لم يتم العثور على db.json في مساحة الخدمة الحالية.");
  }
  try {
    const raw = fs.readFileSync(DB_PATH);
    JSON.parse(raw.toString("utf8")); // refuse to export a corrupt/incomplete JSON file
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="kora-flick-db-backup.json"');
    return res.status(200).send(raw);
  } catch (e) {
    console.error("Legacy DB export failed:", e.message);
    return res.status(500).send("تعذر تجهيز النسخة الاحتياطية.");
  }
});

app.get("/", (req, res) => res.status(200).json({ ok: true, service: "kora-flick-api" }));
app.get("/health", (req, res) => res.status(200).json({ ok: true, service: "kora-flick-api", storage: dbPool ? "postgresql" : "local-json", timestamp: Date.now() }));

const INDEX_HTML_PATH = path.join(__dirname, "index.html");
// Serve only public assets. Never expose the project root: it contains server.js and may contain db.json backups/state.\napp.use("/assets", express.static(path.join(__dirname, "assets"), { index: false, dotfiles: "deny" }));
app.get(["/app", "/play", "/index.html"], (req, res) => {
  if (fs.existsSync(INDEX_HTML_PATH)) {
    return res.sendFile(INDEX_HTML_PATH);
  }
  return res.status(404).json({ ok: false, error: "INDEX_NOT_FOUND" });
});

function sanitizeName(name) {
  return (
    sanitizeUtf8(name || "لاعب")
      .replace(/[<>&]/g, "")
      .trim()
      .slice(0, 24) || "لاعب"
  );
}

function maskRoomCode(code) {
  const clean = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) return "••••";
  return `••••${clean.slice(-2)}`;
}

function cleanupChallenges() {
  const now = Date.now();
  let changed = false;
  for (const [code, data] of challenges.entries()) {
    if (now - data.updatedAt > CHALLENGE_TTL_MS) {
      if (data.status === "open" && data.stakeDeducted && data.creatorId && db.users[String(data.creatorId)]) {
        const owner = db.users[String(data.creatorId)];
        owner.points = Math.max(0, Number(owner.points) || 0) + Math.max(0, Number(data.stake) || 0);
        data.status = "expired_refunded";
      }
      challenges.delete(code);
      changed = true;
    }
  }
  if (changed) saveDb();
  for (const [key, ts] of recentChallenges.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) recentChallenges.delete(key);
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_PRIZES = [300, 150, 50];
function ensureWeeklyCompetition() {
  const now = Date.now();
  let w = db.weeklyCompetition;
  if (!w || !Number(w.startAt) || !Number(w.endAt)) {
    w = db.weeklyCompetition = { round: 1, startAt: now, endAt: now + WEEK_MS, scores: {}, lastSettlement: null };
    saveDb();
  }
  let settled = false;
  while (now >= Number(w.endAt)) {
    const finishedRound = Number(w.round) || 1;
    const ranked = Object.entries(w.scores || {})
      .map(([id, pts]) => [String(id), Number(pts) || 0])
      .filter(([, pts]) => pts > 0)
      .sort((a, b) => b[1] - a[1]);
    const winners = [];
    ranked.slice(0, 3).forEach(([id, score], i) => {
      const prize = Number(WEEKLY_PRIZES[i]) || 0;
      const user = db.users[id];
      if (user && prize > 0) {
        user.points = Math.max(0, Number(user.points) || 0) + prize;
        user.lastWeeklyReward = {
          round: finishedRound,
          rank: i + 1,
          prize,
          score,
          settledAt: Number(w.endAt),
          claimed: false
        };
        winners.push({ userId: Number(id), rank: i + 1, prize, score });
      }
    });
    const nextStart = Number(w.endAt);
    w = db.weeklyCompetition = {
      round: finishedRound + 1,
      startAt: nextStart,
      endAt: nextStart + WEEK_MS,
      scores: {},
      lastSettlement: { round: finishedRound, settledAt: nextStart, winners }
    };
    settled = true;
    saveDb();
  }
  if (settled) console.log("Weekly competition settled:", JSON.stringify(w.lastSettlement));
  return w;
}
function addWeeklyPoints(userId, amount) {
  const w = ensureWeeklyCompetition();
  const key = String(userId);
  w.scores[key] = Math.max(0, Number(w.scores[key])||0) + Math.max(0, Number(amount)||0);
  saveDb();
}
function getWeeklyLeaderboard() {
  const w = ensureWeeklyCompetition();
  return Object.entries(w.scores || {}).map(([id, points]) => {
    const u = db.users[String(id)] || {};
    return { userId: Number(id), name: u.name || "لاعب", photoUrl: typeof u.photoUrl === "string" ? u.photoUrl : "", points: Number(points)||0, wins: Number(u.wins)||0, losses: Number(u.losses)||0, played: Number(u.played)||0 };
  }).sort((a,b) => b.points-a.points).slice(0,14);
}

function ensureUser(tgUser) {
  const id = Number(tgUser.id);
  const key = String(id);
  if (!db.users[key]) {
    db.users[key] = {
      id,
      name: sanitizeName(tgUser.first_name || tgUser.username || "لاعب"),
      username: tgUser.username || "",
      points: STARTING_POINTS,
      welcomeBonusClaimed: true,
      createdAt: Date.now()
    };
    saveDb();
  } else {
    db.users[key].name = sanitizeName(tgUser.first_name || db.users[key].name);
    if (tgUser.username) db.users[key].username = tgUser.username;
    saveDb();
  }
  return db.users[key];
}

async function telegramRequest(method, payload) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify(payload)
    });
    return await r.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

const SKIP_GROUP_CHECK = String(process.env.SKIP_GROUP_CHECK || "true").toLowerCase() !== "false";
const GROUP_CHAT_IDS = String(process.env.CHAT_ID || "@Kora_7_9")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => (/^-?\d+$/.test(s) || s.startsWith("@") ? s : `@${s}`));

async function checkMembershipDetail(userId) {
  if (SKIP_GROUP_CHECK) return { joined: true, reason: "SKIPPED" };
  if (!BOT_TOKEN) return { joined: false, reason: "NO_TOKEN" };
  const candidates = GROUP_CHAT_IDS.length ? GROUP_CHAT_IDS : ["@Kora_7_9"];
  let lastReason = "TELEGRAM_API_ERROR";
  for (const chatId of candidates) {
    try {
      const res = await telegramRequest("getChatMember", {
        chat_id: chatId,
        user_id: Number(userId)
      });
      if (!res || !res.ok || !res.result) {
        const desc = res && res.description ? res.description : "TELEGRAM_API_ERROR";
        lastReason = desc;
        console.error("getChatMember failed:", { chatId, userId, code: res && res.error_code, description: desc });
        continue;
      }
      const status = res.result.status;
      const joined = status === "creator" || status === "administrator" || status === "member" || status === "restricted";
      if (joined) return { joined: true, reason: status };
      lastReason = status;
    } catch (e) {
      lastReason = e.message || "NETWORK_ERROR";
      console.error("getChatMember exception:", { chatId, error: e.message });
    }
  }
  return { joined: false, reason: lastReason };
}

async function isUserInGroup(userId) {
  const detail = await checkMembershipDetail(userId);
  return Boolean(detail.joined);
}


async function removeOldGroupLeaderboard() {
  if (!BOT_TOKEN || !db.groupBoard || !db.groupBoard.messageId) return;
  const chatId = db.groupBoard.chatId || CHAT_ID;
  await telegramRequest("deleteMessage", { chat_id: chatId, message_id: db.groupBoard.messageId }).catch(() => null);
  db.groupBoard = { chatId: null, messageId: null };
  saveDb();
}

function buildGroupBoardText() {
  const list = Object.values(db.users)
    .sort((a, b) => (b.points || 0) - (a.points || 0))
    .slice(0, 10);

  const lines = [
    "╔═══════════════════════════╗",
    "⚽  لـوحـة صـدارة كـورة فـلـيـك  ⚽",
    "╚═══════════════════════════╝",
    "✨ نخبة اللاعبين والنقاط الحالية ✨",
    "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄"
  ];

  if (!list.length) {
    lines.push("⏳ لا يوجد لاعبون مسجلون بعد… كن أول المتصدرين!");
  } else {
    list.forEach((u, idx) => {
      const rankBadge =
        idx === 0 ? "👑 ①" :
        idx === 1 ? "🥈 ②" :
        idx === 2 ? "🥉 ③" :
        `🏅 ${idx + 1}`;
      const cleanName = sanitizeUtf8(u.name || "لاعب");
      lines.push(`${rankBadge}  ${cleanName}`);
      lines.push(`    └─ 🆔 ${u.id}  •  💎 ${u.points} نقطة`);
    });
  }

  lines.push("┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄");
  lines.push("🚀 ادخل اللعبة لخوض التحديات، تحويل النقاط، وتحديث صدارتك.");
  return sanitizeUtf8(lines.join("\n"));
}

async function syncGroupBoard(targetChatId) {
  if (!BOT_TOKEN) return;
  const chatId = targetChatId || db.groupBoard.chatId || CHAT_ID;
  const text = buildGroupBoardText();
  const markup = {
    inline_keyboard: [
      [buildGroupLaunchButton("🎮 دخول البوت واللعبة", "play")],
      [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
    ]
  };

  if (db.groupBoard.messageId && String(db.groupBoard.chatId) === String(chatId)) {
    const edited = await telegramRequest("editMessageText", {
      chat_id: chatId,
      message_id: db.groupBoard.messageId,
      text,
      disable_web_page_preview: true,
      reply_markup: markup
    }).catch(() => null);
    if (edited && edited.ok) return;
  }

  const sent = await telegramRequest("sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: markup
  }).catch(() => null);

  if (sent && sent.ok && sent.result && sent.result.message_id) {
    db.groupBoard = { chatId, messageId: sent.result.message_id };
    saveDb();
  }
}

function getDailyDateKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Aden", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date());
}


function buildGroupLaunchButton(text, startParam) {
  const cleanParam = String(startParam || "").trim();
  const tgUrl = cleanParam
    ? `https://t.me/${BOT_USERNAME}?startapp=${encodeURIComponent(cleanParam)}`
    : WEBAPP_URL;
  return { text, url: tgUrl };
}

function buildGameLaunchButton(text, startParam) {
  const cleanParam = String(startParam || "").trim();
  const baseHttps = (APP_URL || process.env.WEBAPP_URL || "").trim();
  const isHttpsWebApp = /^https:\/\//i.test(baseHttps) && !/t\.me\//i.test(baseHttps);

  if (isHttpsWebApp) {
    const u = new URL(baseHttps.endsWith(".html") ? baseHttps : `${baseHttps.replace(/\/$/, "")}/index.html`);
    if (cleanParam) u.searchParams.set("startapp", cleanParam);
    return { text, web_app: { url: u.toString() } };
  }

  const tgUrl = cleanParam
    ? `https://t.me/${BOT_USERNAME}?startapp=${encodeURIComponent(cleanParam)}`
    : WEBAPP_URL;
  return { text, url: tgUrl };
}

async function sendPanelMessage(chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, caption: text, reply_markup: replyMarkup };
  if (db.panelImageFileId) {
    const photoResult = await telegramRequest("sendPhoto", {
      ...payload,
      photo: db.panelImageFileId
    }).catch(() => null);
    if (photoResult && photoResult.ok) return photoResult;
  }
  return telegramRequest("sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: replyMarkup
  }).catch(() => null);
}

async function updatePanelMessage(chatId, messageId, text, replyMarkup, isPhoto) {
  if (isPhoto) {
    const edited = await telegramRequest("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      caption: text,
      reply_markup: replyMarkup
    }).catch(() => null);
    if (edited && edited.ok) return edited;
  }
  if (messageId) {
    await telegramRequest("deleteMessage", {
      chat_id: chatId,
      message_id: messageId
    }).catch(() => null);
  }
  return sendPanelMessage(chatId, text, replyMarkup);
}

function getReferralLink(userId) {
  return `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
}

function buildMainMenuText(user) {
  const points = Math.max(0, Number(user.points) || 0);
  return sanitizeUtf8([
    "╭━━━━━━━━━━━━━━━━━━━━━━╮",
    "       ⚽  كــورة فــلــيــك",
    "         𝐊𝐎𝐑𝐀 𝐅𝐋𝐈𝐂𝐊",
    "╰━━━━━━━━━━━━━━━━━━━━━━╯",
    "",
    "👤  أهلاً بك في ملعب الأبطال",
    "🎮  اللاعب: " + sanitizeUtf8(user.name || "لاعب"),
    "🆔  رقم اللاعب: " + user.id,
    "",
    "╭─────── 💎 رصيدك ───────╮",
    "          " + points + " نقطة",
    "╰───────────────────────╯",
    "",
    "🏆  تحدَّ، نافس، واجمع النقاط!",
    "اختر إحدى الخدمات من القائمة:"
  ].join("\n"));
}

function buildFreePointsKeyboard(user) {
  const claimedToday = user.dailyGiftDate === getDailyDateKey();
  return {
    inline_keyboard: [
      [
        { text: claimedToday ? "✅ تم استلام الهدية" : "🎁 استلام +3 نقاط", callback_data: "daily_gift" },
        { text: "👥 دعوة الأصدقاء", callback_data: "invite" }
      ],
      [
        { text: "🔄 تحديث", callback_data: "free_points" }
      ],
      [
        { text: "⬅️ رجوع للقائمة", callback_data: "refresh_me" }
      ]
    ]
  };
}

function buildFreePointsText(user) {
  const claimedToday = user.dailyGiftDate === getDailyDateKey();
  return sanitizeUtf8([
    "╭━━━━━━━━━━━━━━━━━━━━━━╮",
    "        🎁  مركز المكافآت",
    "         𝐅𝐑𝐄𝐄 𝐏𝐎𝐈𝐍𝐓𝐒",
    "╰━━━━━━━━━━━━━━━━━━━━━━╯",
    "",
    "💎  رصيدك الحالي: " + (Number(user.points) || 0) + " نقطة",
    "━━━━━━━━━━━━━━━━━━━━━━",
    claimedToday ? "✅  استلمت هديتك اليومية لهذا اليوم" : "🎁  هديتك اليومية جاهزة!",
    claimedToday ? "⏳  عد غداً لتحصل على 3 نقاط جديدة." : "✨  احصل على 3 نقاط مجانية كل يوم.",
    "",
    "اختر الهدية من الزر بالأسفل واستمتع!"
  ].join("\n"));
}

function buildInviteText(user) {
  const referralCount = Array.isArray(user.referrals) ? user.referrals.length : 0;
  return sanitizeUtf8([
    "╭━━━━━━━━━━━━━━━━━━━━━━╮",
    "        📤  بوابة الأصدقاء",
    "        𝐈𝐍𝐕𝐈𝐓𝐄 𝐅𝐑𝐈𝐄𝐍𝐃𝐒",
    "╰━━━━━━━━━━━━━━━━━━━━━━╯",
    "",
    "🎁  ادعُ أصدقاءك واربح 20 نقطة",
    "عن كل لاعب جديد ينضم عبر رابطك.",
    "",
    "╭────── 📊 إحصائياتك ──────╮",
    "👥  الدعوات الناجحة: " + referralCount,
    "💎  نقاط الدعوات: " + (Number(user.referralPoints) || 0),
    "╰────────────────────────╯",
    "",
    "🚀 شارك رابطك وابدأ بجمع المكافآت!"
  ].join("\n"));
}

function buildInviteKeyboard(user) {
  const referralLink = getReferralLink(user.id);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(referralLink)}&text=${encodeURIComponent("⚽ انضم إلى كورة فليك والعب معي!")}`;
  return {
    inline_keyboard: [
      [{ text: "📤 مشاركة الدعوة", url: shareUrl }],
      [{ text: "🔗 فتح رابط الدعوة", url: referralLink }],
      [{ text: "⬅️ رجوع للقائمة", callback_data: "refresh_me" }]
    ]
  };
}

function buildMainMenuKeyboard(user) {
  return {
    inline_keyboard: [
      [buildGameLaunchButton("🎮 دخول اللعبة", "play")],
      [
        { text: "🎁 نقاط مجانية", callback_data: "free_points" },
        { text: "📤 دعوة صديق", callback_data: "invite" }
      ],
      [
        { text: "💎 تحويل النقاط", callback_data: "transfer_start" }
      ],
      [
        { text: "🛟 الدعم الفني", callback_data: "contact_start" },
        { text: "💬 جروب اللعبة", url: GROUP_URL }
      ],
      [
        { text: "🔄 تحديث بياناتي", callback_data: "refresh_me" }
      ]
    ]
  };
}

function buildForceJoinKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "💬 جروب اللعبة", url: GROUP_URL }],
      [{ text: "✅ التحقق من الاشتراك", callback_data: "check_sub" }]
    ]
  };
}

async function sendForceJoinMessage(chatId, messageIdToEdit, _startParam) {
  const text = sanitizeUtf8([
    "⚠️ الاشتراك الإجباري مطلوب!",
    "",
    "يجب الاشتراك أولاً في جروب اللعبة لاستخدام البوت أو الدخول في التحديات."
  ].join("\n"));

  const payload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: buildForceJoinKeyboard()
  };

  if (messageIdToEdit) {
    payload.message_id = messageIdToEdit;
    const edited = await telegramRequest("editMessageText", payload).catch(() => null);
    if (edited && edited.ok) return;
  }
  await telegramRequest("sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: buildForceJoinKeyboard()
  }).catch(() => {});
}

app.post("/webhook", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.sendStatus(200);
    const update = req.body || {};

    if (update.message) {
      const msg = update.message;
      const chatId = msg.chat.id;
      const from = msg.from;
      if (!from || from.is_bot) return res.sendStatus(200);

      const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
      const text = (msg.text || "").trim();

      if (isGroup) return res.sendStatus(200);

      // Admin can upload/replace the shared image used on all main bot panels.
      if (Array.isArray(msg.photo) && ADMIN_USER_ID && Number(from.id) === ADMIN_USER_ID) {
        const bestPhoto = msg.photo[msg.photo.length - 1];
        if (bestPhoto && bestPhoto.file_id) {
          db.panelImageFileId = bestPhoto.file_id;
          saveDb();
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: "✅ تم حفظ صورة لوحات البوت. ستظهر مع القائمة الرئيسية والنقاط والدعوات."
          }).catch(() => {});
        }
        return res.sendStatus(200);
      }

      // Register a referral on the very first /start, even if the new player
      // still needs to join the required group. This prevents losing the invite.
      if (text.startsWith("/start ref_")) {
        const isNewReferralUser = !db.users[String(from.id)];
        const referralUser = ensureUser(from);
        const referrerId = String(text.split(" ").slice(1).join(" ").slice(4))
          .replace(/[^0-9]/g, "").slice(0, 24);
        const referrer = referrerId ? db.users[referrerId] : null;
        if (isNewReferralUser && referrer && Number(referrerId) !== Number(from.id) && !referralUser.referredBy) {
          referralUser.referredBy = referrerId;
          referrer.referrals = Array.isArray(referrer.referrals) ? referrer.referrals : [];
          if (!referrer.referrals.includes(String(from.id))) {
            referrer.referrals.push(String(from.id));
            referrer.points = Math.max(0, Number(referrer.points) || 0) + 20;
            referrer.referralPoints = Math.max(0, Number(referrer.referralPoints) || 0) + 20;
            await telegramRequest("sendMessage", {
              chat_id: Number(referrerId),
              text: `🎉 انضم صديق جديد عبر رابط دعوتك!\n💰 تمت إضافة 20 نقطة إلى رصيدك.\n🪙 رصيدك الآن: ${referrer.points} نقطة`
            }).catch(() => {});
          }
          saveDb();
        }
      }

      const startPayloadForJoin = text.startsWith("/start ") ? text.split(" ").slice(1).join(" ").trim() : "";
      const joined = await isUserInGroup(from.id);
      if (!joined) {
        await sendForceJoinMessage(chatId, null, startPayloadForJoin);
        return res.sendStatus(200);
      }

      const isFirstStart = !db.users[String(from.id)];
      const user = ensureUser(from);
      const session = userSessions.get(from.id);

      if (text === "/start" || text.startsWith("/start ") || text === "بدء الاستخدام" || text.toLowerCase() === "start") {
        userSessions.delete(from.id);
        const startPayload = text.includes(" ") ? text.split(" ").slice(1).join(" ").trim() : "";

        if (startPayload.startsWith("ref_")) {
          const referrerId = String(startPayload.slice(4)).replace(/[^0-9]/g, "").slice(0, 24);
          const referrer = referrerId ? db.users[referrerId] : null;
          if (isFirstStart && referrer && Number(referrerId) !== Number(from.id) && !user.referredBy) {
            user.referredBy = referrerId;
            referrer.referrals = Array.isArray(referrer.referrals) ? referrer.referrals : [];
            if (!referrer.referrals.includes(String(from.id))) {
              referrer.referrals.push(String(from.id));
              referrer.points = Math.max(0, Number(referrer.points) || 0) + 20;
              referrer.referralPoints = Math.max(0, Number(referrer.referralPoints) || 0) + 20;
              await telegramRequest("sendMessage", { chat_id: Number(referrerId), text: `🎉 انضم صديق جديد عبر رابط دعوتك!\n💰 تمت إضافة 20 نقطة إلى رصيدك.\n🪙 رصيدك الآن: ${referrer.points} نقطة` }).catch(() => {});
            }
            saveDb();
          }
        }

        if (startPayload.startsWith("accept_")) {
          const roomCode = String(startPayload.slice(7) || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
          const ch = roomCode ? challenges.get(roomCode) : null;
          if (!ch || ch.status !== "open") {
            await telegramRequest("sendMessage", { chat_id: chatId, text: "❌ هذا التحدي لم يعد متاحاً أو تم قبوله بالفعل." });
            return res.sendStatus(200);
          }
          if (Number(ch.creatorId) === Number(from.id)) {
            await telegramRequest("sendMessage", { chat_id: chatId, text: "❌ لا يمكنك قبول التحدي الذي أنشأته بنفسك." });
            return res.sendStatus(200);
          }
          const stake = Number(ch.stake);
          const balance = Math.max(0, Number(user.points) || 0);
          if (!Number.isSafeInteger(stake) || stake <= 0 || !ALLOWED_STAKES.has(stake) || balance < stake) {
            await telegramRequest("sendMessage", {
              chat_id: chatId,
              text: `❌ رصيدك لا يكفي لهذا الرهان\n\n💰 الرصيد الحالي: ${balance} نقطة\n💰 مبلغ الرهان: ${stake} نقطة\n\nاشحن رصيدك أو حوّل نقاطاً إلى حسابك ثم حاول مجدداً.`,
              reply_markup: { inline_keyboard: [[{ text: "🔄 تحديث الرصيد", callback_data: "refresh_me" }]] }
            });
            return res.sendStatus(200);
          }
          // Mark the challenge accepted synchronously so a second player cannot claim it.
          // Persist the state before confirming acceptance; Telegram messaging must not block the webhook.
          ch.status = "accepted";
          ch.acceptedBy = sanitizeName([from.first_name, from.last_name].filter(Boolean).join(" ") || user.name);
          ch.acceptedById = Number(from.id);
          ch.stakeDeducted = false;
          ch.updatedAt = Date.now();
          // Update the in-memory challenge immediately and persist in the background.
          // A slow database write must not delay the accept confirmation or game launch.
          void saveDb();

          const replyTask = telegramRequest("sendMessage", {
            chat_id: chatId,
            text: `✅ تم قبول التحدي بنجاح!\n🪙 رصيدك الحالي: ${user.points} نقطة (لن تُخصم النقاط إلا عند الخسارة أو الخروج بعد قبول الخصم)\n\nاستعد للمباراة ⚽`,
            reply_markup: { inline_keyboard: [[buildGroupLaunchButton("🎮 الانتقال إلى اللعب الآن", `join_${roomCode}_${stake}`)]] }
          }).catch((err) => {
            console.error("Accept confirmation message failed:", err?.message || err);
            return null;
          });

          // Remove the old group post in the background; never make acceptance wait for Telegram group operations.
          const groupTask = deleteGroupChallengePost(ch)
            .then(() => saveDb())
            .catch((err) => {
              console.error("Delete accepted challenge post failed:", err?.message || err);
              return null;
            });

          void Promise.all([replyTask, groupTask]);
          return res.sendStatus(200);
        }

        if (startPayload.startsWith("join_")) {
          const parts = startPayload.split("_");
          const roomCode = String(parts[1] || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
          const stake = Number(parts[2] || 0);
          const ch = roomCode ? challenges.get(roomCode) : null;

          if (roomCode && ch) {
            const gameJoinUrl = `https://t.me/${BOT_USERNAME}?startapp=join_${roomCode}_${ch.stake || stake}`;
            const safeHostName = sanitizeUtf8(ch.playerName || "لاعب");
            const joinCardText = sanitizeUtf8([
              "⚔️ دعوة للدخول في التحدي",
              "━━━━━━━━━━━━━━━━━━━━",
              `👤 صاحب التحدي: ${safeHostName}`,
              `🪙 الرهان: ${ch.stake || stake} نقطة`,
              `🎮 الغرفة: ${maskRoomCode(roomCode)}`,
              "",
              "اضغط على الزر بالأسفل للدخول إلى التحدي مباشرة:"
            ].join("\n"));

            await telegramRequest("sendMessage", {
              chat_id: chatId,
              text: joinCardText,
              reply_markup: {
                inline_keyboard: [
                  [buildGroupLaunchButton("⚔️ الدخول للتحدي الآن", `join_${roomCode}_${ch.stake || stake}`)],
                  [{ text: "🏠 القائمة الرئيسية", callback_data: "refresh_me" }]
                ]
              }
            }).catch((err) => console.error("Join challenge card failed:", err));
            return res.sendStatus(200);
          } else if (roomCode && Number.isFinite(stake) && stake > 0) {
            const gameJoinUrl = `https://t.me/${BOT_USERNAME}?startapp=join_${roomCode}_${stake}`;
            const joinCardText = sanitizeUtf8([
              "⚔️ الدخول في التحدي",
              "━━━━━━━━━━━━━━━━━━━━",
              `🪙 الرهان: ${stake} نقطة`,
              `🎮 الغرفة: ${maskRoomCode(roomCode)}`,
              "",
              "اضغط على الزر بالأسفل للدخول إلى التحدي:"
            ].join("\n"));

            await telegramRequest("sendMessage", {
              chat_id: chatId,
              text: joinCardText,
              reply_markup: {
                inline_keyboard: [
                  [buildGroupLaunchButton("⚔️ الدخول للتحدي الآن", `join_${roomCode}_${ch.stake || stake}`)],
                  [{ text: "🏠 القائمة الرئيسية", callback_data: "refresh_me" }]
                ]
              }
            }).catch((err) => console.error("Join challenge fallback card failed:", err));
            return res.sendStatus(200);
          }
        }

        await sendPanelMessage(chatId, buildMainMenuText(user), buildMainMenuKeyboard(user));
        return res.sendStatus(200);
      }

      if (session && session.mode === "transfer_id") {
        const targetId = Number(text.replace(/[^0-9]/g, ""));
        if (!targetId || !db.users[String(targetId)]) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: "❌ لم يتم العثور على لاعب بهذا الآيدي (يجب أن يكون قد دخل البوت مرة واحدة على الأقل). أرسل الآيدي الصحيح أو اضغط إلغاء.",
            reply_markup: { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "cancel_session" }]] }
          });
          return res.sendStatus(200);
        }
        if (targetId === from.id) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: "❌ لا يمكنك تحويل النقاط إلى نفس الآيدي الخاص بك.",
            reply_markup: { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "cancel_session" }]] }
          });
          return res.sendStatus(200);
        }

        const targetUser = db.users[String(targetId)];
        const safeTargetName = sanitizeUtf8(targetUser?.name || "لاعب");
        userSessions.set(from.id, { mode: "transfer_amount", targetId: String(targetId) });
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: sanitizeUtf8(`✅ المستلم: ${safeTargetName}\nأرسل الآن عدد النقاط التي تريد إرسالها:`),
          reply_markup: { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "cancel_session" }]] }
        });
        return res.sendStatus(200);
      }

      if (session && session.mode === "transfer_amount") {
        const amountText = String(text || "").trim();
        const amount = /^\d+$/.test(amountText) ? Number(amountText) : NaN;
        const target = db.users[String(session.targetId)];
        userSessions.delete(from.id);

        if (!Number.isFinite(amount) || amount <= 0) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: "❌ قيمة غير صالحة. تم إلغاء التحويل.",
            reply_markup: buildMainMenuKeyboard(user)
          });
          return res.sendStatus(200);
        }
        if (user.points < amount) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: `❌ رصيدك غير كافٍ (${user.points} نقطة).`,
            reply_markup: buildMainMenuKeyboard(user)
          });
          return res.sendStatus(200);
        }
        if (!target) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: "❌ حساب المستلم غير متوفر.",
            reply_markup: buildMainMenuKeyboard(user)
          });
          return res.sendStatus(200);
        }

        user.points -= amount;
        target.points += amount;
        saveDb();

        const safeTargetName = sanitizeUtf8(target.name || "لاعب");
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: sanitizeUtf8(`✅ تم تحويل ${amount} نقطة بنجاح إلى ${safeTargetName} (ID: ${target.id})`),
          reply_markup: buildMainMenuKeyboard(user)
        }).catch((err) => console.error("Sender confirm failed:", err));

        const safeSenderName = sanitizeUtf8(user.name || "لاعب");
        const notifyText = sanitizeUtf8(
          `🎁 وصلك تحويل بقيمة ${amount} نقطة من ${safeSenderName} (ID: ${user.id}).`
        );

        const chatIdTarget = String(target.id || "").trim();
        const notifyRes = await telegramRequest("sendMessage", {
          chat_id: /^-?\d+$/.test(chatIdTarget) ? Number(chatIdTarget) : chatIdTarget,
          text: notifyText
        }).catch((err) => ({ ok: false, description: err?.message || "SEND_FAILED" }));

        if (!notifyRes || !notifyRes.ok) {
          console.error("Transfer notify failed:", {
            targetId: target.id,
            error_code: notifyRes?.error_code,
            description: notifyRes?.description
          });
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: `⚠️ تم تحويل النقاط، لكن تعذر إرسال الإشعار (${sanitizeUtf8(notifyRes?.description || "UNKNOWN_ERROR")}).`
          }).catch(() => {});
        }

        return res.sendStatus(200);
      }

      if (session && session.mode === "contact") {
        userSessions.delete(from.id);
        const forwardText = sanitizeUtf8([
          "📩 رسالة تواصل جديدة من بوت كورة فليك",
          `👤 الاسم: ${sanitizeUtf8(user.name || "لاعب")}`,
          `🆔 الآيدي: ${user.id}`,
          `💬 الرسالة: ${text}`
        ].join("\n"));

        if (ADMIN_USER_ID) {
          await telegramRequest("sendMessage", {
            chat_id: ADMIN_USER_ID,
            text: forwardText
          }).catch(() => {});
        }

        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: "✅ تم إرسال رسالتك بنجاح.",
          reply_markup: buildMainMenuKeyboard(user)
        });
        return res.sendStatus(200);
      }

      await telegramRequest("sendMessage", {
        chat_id: chatId,
        text: buildMainMenuText(user),
        reply_markup: buildMainMenuKeyboard(user)
      });
      return res.sendStatus(200);
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      const from = cq.from;
      const chatId = cq.message ? cq.message.chat.id : from.id;
      const messageId = cq.message ? cq.message.message_id : null;
      const data = cq.data || "";

      await telegramRequest("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});

      const membership = await checkMembershipDetail(from.id);
      if (!membership.joined) {
        if (data === "check_sub") {
          const hint =
            membership.reason === "USER_NOT_PARTICIPANT" || membership.reason === "left" || membership.reason === "kicked"
              ? "❌ لم يتم العثور على اشتراكك في الجروب بعد."
              : "⚠️ تعذر التحقق من الجروب حاليًا (تأكد أن البوت مشرف في الجروب وأن CHAT_ID صحيح).";
          await telegramRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: hint,
            show_alert: true
          }).catch(() => {});
        }
        await sendForceJoinMessage(chatId, messageId);
        return res.sendStatus(200);
      }

      const user = ensureUser(from);

      if (data === "check_sub" || data === "refresh_me" || data === "cancel_session" || data === "cancel_transfer") {
        userSessions.delete(from.id);
        if (data === "check_sub") {
          await telegramRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "✅ تم التحقق من اشتراكك بنجاح!",
            show_alert: false
          }).catch(() => {});
        }
        await updatePanelMessage(chatId, messageId, buildMainMenuText(user), buildMainMenuKeyboard(user), Boolean(cq.message && cq.message.photo));
        return res.sendStatus(200);
      }

      if (data === "invite") {
        await updatePanelMessage(chatId, messageId, buildInviteText(user), buildInviteKeyboard(user), Boolean(cq.message && cq.message.photo));
        return res.sendStatus(200);
      }

      if (data === "free_points") {
        await updatePanelMessage(chatId, messageId, buildFreePointsText(user), buildFreePointsKeyboard(user), Boolean(cq.message && cq.message.photo));
        return res.sendStatus(200);
      }

      if (data === "daily_gift") {
        const today = getDailyDateKey();
        if (user.dailyGiftDate === today) {
          await telegramRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "✅ لقد استلمت الهدية اليومية بالفعل.",
            show_alert: false
          }).catch(() => {});
          return res.sendStatus(200);
        }
        user.points = Math.max(0, Number(user.points) || 0) + 3;
        user.dailyGiftDate = today;
        user.dailyGiftClaimedAt = Date.now();
        saveDb();
        await telegramRequest("answerCallbackQuery", {
          callback_query_id: cq.id,
          text: "🎉 تم إضافة +3 نقاط إلى رصيدك!",
          show_alert: false
        }).catch(() => {});
        await updatePanelMessage(chatId, messageId, buildFreePointsText(user), buildFreePointsKeyboard(user), Boolean(cq.message && cq.message.photo));
        return res.sendStatus(200);
      }

      if (data === "transfer_start") {
        userSessions.set(from.id, { mode: "transfer_id" });
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: "💸 تحويل النقاط بالآيدي\nأرسل الآيدي الرقمي للاعب المراد التحويل إليه:",
          reply_markup: { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "cancel_session" }]] }
        });
        return res.sendStatus(200);
      }

      if (data === "contact_start") {
        userSessions.set(from.id, { mode: "contact" });
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: `📩 التواصل معي\nاكتب رسالتك هنا وسأستلمها، أو افتح الرابط المباشر: ${ADMIN_CONTACT_URL}`,
          reply_markup: { inline_keyboard: [[{ text: "❌ إلغاء", callback_data: "cancel_session" }]] }
        });
        return res.sendStatus(200);
      }
    }

    return res.sendStatus(200);
  } catch (e) {
    console.error("Webhook error:", e.message);
    return res.sendStatus(200);
  }
});

app.post("/api/challenge", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(500).json({ ok: false, error: "NO_TOKEN" });

    cleanupChallenges();
    const body = req.body || {};
    const stake = Number(body.stake);
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const authUser = verifyTelegramInitData(body.initData);
    const playerName = sanitizeName(authUser ? [authUser.first_name, authUser.last_name].filter(Boolean).join(" ") : body.playerName);
    const hideRoomCode = body.hideRoomCode !== false;
    const userId = authUser ? Number(authUser.id) : null;

    if (!roomCode || !Number.isFinite(stake) || stake <= 0) {
      return res.status(400).json({ ok: false, error: "BAD_DATA" });
    }
    if (!ALLOWED_STAKES.has(stake)) {
      return res.status(400).json({ ok: false, error: "INVALID_STAKE" });
    }

    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(400).json({ ok: false, error: "USER_ID_REQUIRED" });
    }
    {
      const joined = await isUserInGroup(userId);
      if (!joined) {
        return res.status(403).json({ ok: false, error: "SUBSCRIPTION_REQUIRED", groupUrl: GROUP_URL });
      }
      if (!db.users[String(userId)]) {
        db.users[String(userId)] = { id: userId, name: playerName, username: authUser.username || "", points: STARTING_POINTS, welcomeBonusClaimed: true, createdAt: Date.now() };
        saveDb();
      } else {
        db.users[String(userId)].name = playerName;
        if (authUser.username) db.users[String(userId)].username = String(authUser.username);
      }
      if ((Number(db.users[String(userId)].points) || 0) < stake) {
        return res.status(409).json({ ok: false, error: "INSUFFICIENT_POINTS" });
      }
    }

    const now = Date.now();
    const dedupKey = `${playerName}:${stake}:${roomCode}`;
    const prevTs = recentChallenges.get(dedupKey);
    if (prevTs && now - prevTs < DEDUP_WINDOW_MS) {
      return res.status(200).json({ ok: true, deduplicated: true });
    }
    recentChallenges.set(dedupKey, now);

    const prize = Math.floor(stake * 1.8);
    const roomDisplay = hideRoomCode ? maskRoomCode(roomCode) : roomCode;
    const acceptBotUrl = `https://t.me/${BOT_USERNAME}?start=accept_${roomCode}`;

    const safePlayerName = sanitizeUtf8(playerName || "لاعب");
    const text = sanitizeUtf8([
      `⚔️ ${safePlayerName} يريد اللعب ويطلب خصمًا قويًا!`,
      "",
      `💰 مبلغ الرهان: ${stake} نقطة`,
      `🏆 الجائزة: ${prize} نقطة`,
      "",
      "تحدٍ 1vs1 بلعبة كرة الفليك ⚽"
    ].join("\n"));

    // Save the matchmaking entry first. Group announcements are optional
    // and must never block two players from being paired automatically.
    const challenge = {
      playerName: safePlayerName,
      creatorId: userId,
      stake,
      stakeDeducted: false,
      messageId: null,
      chatId: CHAT_ID,
      status: "open",
      acceptedBy: null,
      acceptedById: null,
      settledAt: null,
      updatedAt: Date.now()
    };
    challenges.set(roomCode, challenge);
    saveDb();

    // Do not make matchmaking wait for Telegram group delivery. The challenge is
    // already registered above, so return immediately and post the announcement
    // in the background. This lets the opponent pair as soon as the seek arrives.
    res.json({ ok: true, message_id: null, group_notification_sent: false, matchmaking_ready: true });
    void telegramRequest("sendMessage", {
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [{ text: "⚔️ قبول التحدي", url: acceptBotUrl }],
          [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
        ]
      }
    }).then((j) => {
      if (j && j.ok) {
        challenge.messageId = j.result && j.result.message_id ? j.result.message_id : null;
        challenge.updatedAt = Date.now();
        saveDb();
      } else {
        console.warn("Group challenge announcement failed; matchmaking remains active:", j && j.description ? j.description : "TELEGRAM_ERROR");
      }
    }).catch((telegramError) => {
      console.warn("Group challenge announcement error; matchmaking remains active:", telegramError && telegramError.message ? telegramError.message : "TELEGRAM_ERROR");
    });
    return;
  } catch (e) {
    const isAbort = e && e.name === "AbortError";
    return res.status(isAbort ? 504 : 500).json({
      ok: false,
      error: isAbort ? "TELEGRAM_TIMEOUT" : e.message || "SERVER_ERROR"
    });
  }
});

app.post("/api/challenge/cancel", async (req, res) => {
  try {
    const body = req.body || {};
    const authUser = verifyTelegramInitData(body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const ch = challenges.get(roomCode);
    if (!ch) return res.status(404).json({ ok: false, error: "CHALLENGE_NOT_FOUND" });
    if (Number(ch.creatorId) !== Number(authUser.id)) return res.status(403).json({ ok: false, error: "NOT_CHALLENGE_OWNER" });
    if (ch.status !== "open") return res.status(409).json({ ok: false, error: "CHALLENGE_NOT_OPEN" });
    const owner = db.users[String(authUser.id)];
    if (!owner) return res.status(404).json({ ok: false, error: "PLAYER_ACCOUNT_MISSING" });
    if (ch.stakeDeducted) {
      owner.points = Math.max(0, Number(owner.points) || 0) + Number(ch.stake || 0);
    }
    ch.status = "cancelled_refunded";
    ch.updatedAt = Date.now();
    await saveDb();
    let messageDeleted = false;
    let deleteError = null;
    if (ch.messageId) {
      try {
        const deleted = await awaitCancelMessage(ch.messageId, ch.chatId || CHAT_ID);
        messageDeleted = Boolean(deleted && deleted.ok);
        if (!messageDeleted) deleteError = deleted?.description || "TELEGRAM_DELETE_FAILED";
      } catch (error) {
        deleteError = error.message || "TELEGRAM_DELETE_FAILED";
      }
    }
    return res.json({
      ok: true,
      refunded: Number(ch.stake) || 0,
      points: owner.points,
      messageDeleted,
      ...(deleteError ? { deleteError } : {})
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "CANCEL_ERROR" });
  }
});

async function replaceGroupChallengeMessage(ch, text, replyMarkup) {
  if (!BOT_TOKEN || !ch) {
    console.error("Group announcement skipped:", { hasBotToken: Boolean(BOT_TOKEN), hasChallenge: Boolean(ch) });
    return null;
  }

  const preferredChatId = ch.chatId || CHAT_ID;
  const candidates = [...new Set([preferredChatId, ...GROUP_CHAT_IDS, CHAT_ID].filter(Boolean))];
  let lastError = "NO_TELEGRAM_RESPONSE";

  // Try editing the existing challenge post first.
  if (ch.messageId && preferredChatId) {
    const edited = await telegramRequest("editMessageText", {
      chat_id: preferredChatId,
      message_id: ch.messageId,
      text,
      disable_web_page_preview: true,
      reply_markup: replyMarkup
    }).catch(err => {
      lastError = err.message || "EDIT_NETWORK_ERROR";
      console.error("Telegram editMessageText exception:", { chatId: preferredChatId, messageId: ch.messageId, error: lastError });
      return null;
    });

    if (edited && edited.ok) return ch.messageId;
    if (edited && /message is not modified/i.test(String(edited.description || ""))) return ch.messageId;
    if (edited && edited.description) {
      lastError = edited.description;
      console.error("Telegram editMessageText rejected:", { chatId: preferredChatId, messageId: ch.messageId, errorCode: edited.error_code, description: edited.description });
    }

    // Do not let a failed delete prevent sending a fresh winner announcement.
    await telegramRequest("deleteMessage", {
      chat_id: preferredChatId,
      message_id: ch.messageId
    }).catch(err => {
      console.error("Telegram old challenge delete exception:", { chatId: preferredChatId, messageId: ch.messageId, error: err.message });
      return null;
    });
  }

  // Retry sendMessage against configured group IDs. A stale/wrong stored chat ID
  // must not block delivery to the currently configured group.
  for (const chatId of candidates) {
    const sent = await telegramRequest("sendMessage", {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      reply_markup: replyMarkup
    }).catch(err => {
      lastError = err.message || "SEND_NETWORK_ERROR";
      console.error("Telegram sendMessage exception:", { chatId, error: lastError });
      return null;
    });

    if (sent && sent.ok && sent.result && sent.result.message_id) {
      ch.messageId = sent.result.message_id;
      ch.chatId = chatId;
      return sent.result.message_id;
    }
    if (sent && sent.description) {
      lastError = sent.description;
      console.error("Telegram sendMessage rejected:", { chatId, errorCode: sent.error_code, description: sent.description });
    }
  }

  ch.lastAnnouncementError = String(lastError).slice(0, 300);
  console.error("All Telegram group announcement targets failed:", { candidates, error: lastError });
  return null;
}

async function deleteGroupChallengePost(ch) {
  if (!ch || !BOT_TOKEN) return false;
  const messageId = Number(ch.messageId);
  const chatId = ch.chatId || CHAT_ID;
  if (!Number.isSafeInteger(messageId) || messageId <= 0 || !chatId) {
    console.error("Challenge group post cannot be deleted: missing chat/message id", { chatId, messageId: ch.messageId });
    return false;
  }
  let lastResult = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    lastResult = await telegramRequest("deleteMessage", { chat_id: chatId, message_id: messageId }).catch((err) => {
      console.error("Telegram deleteMessage request failed:", err.message);
      return null;
    });
    if (lastResult && lastResult.ok) {
      ch.messageId = null; ch.chatId = chatId; ch.deletedAt = Date.now();
      return true;
    }
    const description = String(lastResult?.description || "");
    if (/message to delete not found|message_id_invalid|message can't be deleted/i.test(description)) {
      ch.messageId = null; ch.chatId = chatId; ch.deletedAt = Date.now();
      return true;
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 350 * attempt));
  }
  console.error("Challenge group post deletion failed; keeping message id for retry:", { chatId, messageId, description: lastResult?.description || "NO_TELEGRAM_RESPONSE" });
  return false;
}

async function awaitCancelMessage(messageId, chatId = CHAT_ID) {
  if (!BOT_TOKEN || !messageId) {
    return { ok: false, description: "NO_BOT_TOKEN_OR_MESSAGE_ID" };
  }
  return telegramRequest("deleteMessage", {
    chat_id: chatId || CHAT_ID,
    message_id: messageId
  });
}

app.post("/api/challenge/accept", async (req, res) => {
  try {
    cleanupChallenges();
    const body = req.body || {};
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const authUser = verifyTelegramInitData(body.initData);
    const acceptorName = sanitizeName(body.acceptorName || body.playerName || authUser?.first_name || "خصم");
    const acceptorId = authUser ? Number(authUser.id) : null;

    if (!roomCode) return res.status(400).json({ ok: false, error: "BAD_ROOM" });

    const ch = challenges.get(roomCode);
    if (!ch) return res.status(404).json({ ok: false, error: "NOT_FOUND" });
    if (!acceptorId || !Number.isSafeInteger(acceptorId) || acceptorId <= 0) {
      return res.status(400).json({ ok: false, error: "ACCEPTOR_ID_REQUIRED" });
    }

    // Telegram may open the accepted challenge again after the bot has already
    // accepted it. Make retries safe only for the exact same authenticated user.
    if (ch.status !== "open") {
      if (ch.status === "accepted" && Number(ch.acceptedById) === acceptorId) {
        const watchUrl = `https://t.me/${BOT_USERNAME}?startapp=watch_${roomCode}_${ch.stake}`;
        return res.json({
          ok: true,
          status: "accepted",
          stake: Number(ch.stake),
          creatorId: ch.creatorId,
          acceptedBy: ch.acceptedBy,
          watchUrl,
          deduplicated: true
        });
      }
      return res.status(409).json({ ok: false, error: "CHALLENGE_NOT_OPEN", status: ch.status });
    }

    if (ch.creatorId && Number(ch.creatorId) === acceptorId) {
      return res.status(400).json({ ok: false, error: "CANNOT_ACCEPT_OWN_CHALLENGE" });
    }
    if (!db.users[String(acceptorId)]) {
      db.users[String(acceptorId)] = { id: acceptorId, name: acceptorName, username: "", points: STARTING_POINTS, welcomeBonusClaimed: true, createdAt: Date.now() };
    }
    if ((Number(db.users[String(acceptorId)].points) || 0) < Number(ch.stake)) {
      return res.status(409).json({ ok: false, error: "INSUFFICIENT_POINTS" });
    }
    ch.status = "accepted";
    ch.acceptedBy = acceptorName;
    ch.acceptedById = acceptorId;
    ch.stakeDeducted = false;
    ch.updatedAt = Date.now();

    const watchUrl = `https://t.me/${BOT_USERNAME}?startapp=watch_${roomCode}_${ch.stake}`;
    const safePlayer = sanitizeUtf8(ch.playerName || "لاعب");
    const safeAcceptor = sanitizeUtf8(acceptorName || "لاعب");
    const updatedText = sanitizeUtf8([
      "⚔️ قبول التحدي", `قبل ${safeAcceptor} تحدي ${safePlayer}!`,
      "",
      "⏳ تم قبول التحدي، بانتظار انطلاق المباراة...",
      `🪙 الرهان: ${ch.stake} نقطة`
    ].join("\n"));

    const acceptMarkup = {
      inline_keyboard: [[{ text: "💬 جروب اللعبة", url: GROUP_URL }]]
    };

    // The status is changed synchronously above, so another player cannot claim it.
    // Start persistence without holding the HTTP response: slow database writes
    // must not make a successful acceptance appear stuck on the player's phone.
    void saveDb();
    res.json({ ok: true, status: "accepted", stake: Number(ch.stake), creatorId: ch.creatorId, acceptedBy: acceptorName });
    void deleteGroupChallengePost(ch).catch((err) => {
      console.error("Group challenge delete failed:", err?.message || err);
    });
    return;
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "ACCEPT_ERROR" });
  }
});


app.post("/api/challenge/start", async (req, res) => {
  try {
    cleanupChallenges();
    const body = req.body || {};
    const authUser = verifyTelegramInitData(body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    if (!roomCode) return res.status(400).json({ ok: false, error: "BAD_ROOM" });
    const ch = challenges.get(roomCode);
    if (!ch) return res.status(404).json({ ok: false, error: "CHALLENGE_NOT_FOUND" });
    const participants = new Set([Number(ch.creatorId), Number(ch.acceptedById)]);
    if (ch.status !== "accepted" || !participants.has(Number(authUser.id))) {
      return res.status(403).json({ ok: false, error: "NOT_ACCEPTED_MATCH_PARTICIPANT" });
    }
    if (ch.startedAt) {
      const liveSent = await ensureLiveChallengeAnnouncement(ch, roomCode);
      return res.status(liveSent ? 200 : 503).json({ ok: liveSent, status: "started", deduplicated: true, group_message_sent: liveSent });
    }
    ch.startedAt = Date.now();
    ch.updatedAt = ch.startedAt;
    await saveDb();
    const liveSent = await ensureLiveChallengeAnnouncement(ch, roomCode);
    if (!liveSent) return res.status(503).json({ ok: false, error: "LIVE_ANNOUNCEMENT_FAILED" });
    return res.json({ ok: true, status: "started", group_message_sent: true });

  } catch (e) {
    console.error("Challenge start error:", e.message);
    return res.status(500).json({ ok: false, error: "START_ERROR" });
  }
});

async function ensureLiveChallengeAnnouncement(ch, roomCode) {
  if (!BOT_TOKEN || !ch) return false;
  if (ch.liveMessageSentAt && ch.messageId) return true;
  if (ch.messageId) {
    const deleted = await deleteGroupChallengePost(ch);
    if (!deleted) return false;
  }
  const liveText = sanitizeUtf8([
    "⚽ المباراة المباشرة الآن!",
    "",
    `👤 اللاعب الأول: ${ch.playerName || "لاعب"}`,
    `👤 اللاعب الثاني: ${ch.acceptedBy || "الخصم"}`,
    `🪙 الرهان: ${ch.stake} نقطة`,
    "",
    "🔥 تابعوا المواجهة مباشرة!"
  ].join("\n"));
  const markup = { inline_keyboard: [[{ text: "💬 جروب اللعبة", url: GROUP_URL }]] };
  let messageId = null;
  for (let attempt = 1; attempt <= 3 && !messageId; attempt++) {
    messageId = await replaceGroupChallengeMessage(ch, liveText, markup).catch(err => {
      console.error("Live group announcement attempt failed:", err.message); return null;
    });
    if (!messageId && attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
  }
  if (!messageId) return false;
  ch.liveMessageSentAt = Date.now(); ch.liveMessageId = messageId;
  await saveDb(); return true;
}

async function ensureFinalChallengeAnnouncement(ch, roomCode) {
  if (!BOT_TOKEN || !ch || !ch.winnerId || !ch.loserId) return false;
  if (ch.finalMessageSentAt && ch.finalMessageId) return true;
  const winner = db.users[String(ch.winnerId)] || {};
  const loser = db.users[String(ch.loserId)] || {};
  const finalText = sanitizeUtf8([
    `🏆 ${sanitizeName(winner.name || "الفائز")} فاز على ${sanitizeName(loser.name || "الخصم")}!`,
    "", `💰 الجائزة: ${Number(ch.prize) || 0} نقطة`, "",
    "🔥 شكراً للمشاركة في كورة فليك!"
  ].join("\n"));
  const markup = { inline_keyboard: [[buildGroupLaunchButton("🎮 العب الآن", "play")]] };
  let messageId = null;
  for (let attempt = 1; attempt <= 3 && !messageId; attempt++) {
    messageId = await replaceGroupChallengeMessage(ch, finalText, markup).catch(err => {
      console.error("Final group announcement attempt failed:", err.message); return null;
    });
    if (!messageId && attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
  }
  if (messageId) {
    ch.finalMessageSentAt = Date.now();
    ch.finalMessageId = messageId;
    ch.messageId = messageId;
    ch.chatId = ch.chatId || CHAT_ID;
    await saveDb();
    return true;
  }
  console.error("Final winner announcement could not be delivered", {
    roomCode, chatId: ch.chatId || CHAT_ID, hasBotToken: Boolean(BOT_TOKEN),
    winnerId: ch.winnerId, loserId: ch.loserId
  });
  await saveDb(); return false;
}

app.post("/api/challenge/finish", async (req, res) => {
  try {
    cleanupChallenges();
    const body = req.body || {};
    const authUser = verifyTelegramInitData(body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const callerId = Number(authUser.id);
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const winnerId = Number(body.winnerId);
    const loserId = Number(body.loserId);
    if (!roomCode || !Number.isSafeInteger(winnerId) || winnerId <= 0 || !Number.isSafeInteger(loserId) || loserId <= 0 || winnerId === loserId) {
      return res.status(400).json({ ok: false, error: "BAD_MATCH_RESULT" });
    }
    const ch = challenges.get(roomCode);
    if (!ch) return res.status(404).json({ ok: false, error: "CHALLENGE_NOT_FOUND" });
    const participants = new Set([Number(ch.creatorId), Number(ch.acceptedById)]);
    const isForfeit = body.forfeit === true;
    if (!participants.has(callerId)) return res.status(403).json({ ok: false, error: "CALLER_NOT_IN_MATCH" });
    // Normal match results remain host-only. A participant may report a forfeit
    // so a disconnect/voluntary exit can still be settled when the host is gone.
    if (callerId !== Number(ch.creatorId) && !isForfeit) {
      return res.status(403).json({ ok: false, error: "ONLY_MATCH_HOST_CAN_SETTLE" });
    }
    // A non-host may only report their own surrender; the host may report
    // either participant after detecting the opponent's disconnect.
    if (isForfeit && callerId !== Number(ch.creatorId) && callerId !== loserId) {
      return res.status(403).json({ ok: false, error: "FORFEIT_REPORTER_MUST_BE_LOSER" });
    }
    if (!participants.has(winnerId) || !participants.has(loserId) || winnerId === loserId) {
      return res.status(403).json({ ok: false, error: "PLAYER_NOT_IN_MATCH" });
    }
    if (ch.status === "finished") {
      if (Number(ch.winnerId) !== winnerId || Number(ch.loserId) !== loserId) {
        return res.status(409).json({ ok: false, error: "RESULT_ALREADY_SETTLED_DIFFERENTLY" });
      }
      const announcement = await ensureFinalChallengeAnnouncement(ch, roomCode);
      return res.status(200).json({
        ok: true, status: "finished", deduplicated: true,
        winnerId: ch.winnerId, loserId: ch.loserId,
        winnerPoints: db.users[String(ch.winnerId)]?.points,
        loserPoints: db.users[String(ch.loserId)]?.points,
        prize: ch.prize || 0, group_message_sent: announcement
      });
    }
    if (ch.status !== "accepted" || !ch.creatorId || !ch.acceptedById || !ch.startedAt) {
      return res.status(409).json({ ok: false, error: "MATCH_NOT_ACCEPTED" });
    }
    const stake = Number(ch.stake);
    if (!Number.isSafeInteger(stake) || stake <= 0 || !ALLOWED_STAKES.has(stake)) {
      return res.status(400).json({ ok: false, error: "INVALID_STAKE" });
    }
    const winner = db.users[String(winnerId)];
    const loser = db.users[String(loserId)];
    if (!winner || !loser) return res.status(404).json({ ok: false, error: "PLAYER_ACCOUNT_MISSING" });

    // Idempotent settlement: the challenge is marked finished before another request can pay it again.
    const computedPrize = Math.floor(stake * 1.8);
    ch.status = "finished";
    ch.winnerId = winnerId;
    ch.loserId = loserId;
    ch.prize = computedPrize;
    ch.settledAt = Date.now();
    ch.updatedAt = Date.now();
    if (!ch.stakeDeducted) {
      loser.points = Math.max(0, (Number(loser.points) || 0) - stake);
      ch.stakeDeducted = true;
    }
    winner.points = Math.max(0, Number(winner.points) || 0) + computedPrize;
    addWeeklyPoints(winnerId, computedPrize);
    winner.wins = (Number(winner.wins) || 0) + 1;
    loser.losses = (Number(loser.losses) || 0) + 1;
    winner.played = (Number(winner.played) || 0) + 1;
    loser.played = (Number(loser.played) || 0) + 1;
    await saveDb();
    const groupMessageSent = await ensureFinalChallengeAnnouncement(ch, roomCode);
    return res.json({ ok: true, status: "finished", prize: computedPrize, winnerId, loserId, winnerPoints: winner.points, loserPoints: loser.points, group_message_sent: groupMessageSent });
  } catch (e) {
    console.error("Challenge finish error:", e.message);
    return res.status(500).json({ ok: false, error: "FINISH_ERROR" });
  }
});

app.post("/api/user/sync", (req, res) => {
  try {
    const body = req.body || {};
    const authUser = verifyTelegramInitData(body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const id = Number(authUser.id);
    const key = String(id);
    const incomingName = sanitizeName([authUser.first_name, authUser.last_name].filter(Boolean).join(" ") || body.name || "لاعب");
    const incomingPhoto = typeof authUser.photo_url === "string" && authUser.photo_url.startsWith("https://") && authUser.photo_url.length <= 2048 ? authUser.photo_url : "";
    if (!db.users[key]) {
      db.users[key] = { id, name: incomingName, username: String(authUser.username || ""), photoUrl: incomingPhoto, points: STARTING_POINTS, welcomeBonusClaimed: true, createdAt: Date.now() };
    } else {
      db.users[key].name = incomingName;
      if (authUser.username) db.users[key].username = String(authUser.username);
      if (incomingPhoto) db.users[key].photoUrl = incomingPhoto;
      // Existing accounts keep their current balance. Mark legacy accounts as
      // already processed so syncing can never grant the welcome points again.
      db.users[key].welcomeBonusClaimed = true;
    }
    saveDb();
    return res.json({ ok: true, user: { id, name: db.users[key].name, points: Number(db.users[key].points) || 0, wins: Number(db.users[key].wins) || 0, losses: Number(db.users[key].losses) || 0, played: Number(db.users[key].played) || 0, cosmeticInventory: Array.isArray(db.users[key].cosmeticInventory) ? db.users[key].cosmeticInventory : [], equippedFrame: db.users[key].equippedFrame || "" } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "SYNC_ERROR" });
  }
});


app.post("/api/user/balance", (req, res) => {
  const authUser = verifyTelegramInitData(req.body && req.body.initData);
  if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
  const id = Number(authUser.id);
  const user = db.users[String(id)];
  if (!user) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });
  const weeklyReward = (user.lastWeeklyReward && !user.lastWeeklyReward.claimed) ? { ...user.lastWeeklyReward } : null;
  if (user.lastWeeklyReward && !user.lastWeeklyReward.claimed) {
    user.lastWeeklyReward.claimed = true;
    saveDb();
  }
  return res.json({ ok: true, user: { id, name: user.name || "لاعب", points: Number(user.points)||0 }, weeklyReward });
});

const COSMETIC_SHOP = Object.freeze({
  frame_gold: { cost: 80 },
  frame_ice: { cost: 65 },
  frame_fire: { cost: 65 },
  frame_emerald: { cost: 55 },
  frame_violet: { cost: 55 },
  frame_silver: { cost: 40 }
});

function cosmeticUserPayload(user) {
  return {
    id: Number(user.id),
    points: Math.max(0, Number(user.points) || 0),
    cosmeticInventory: Array.isArray(user.cosmeticInventory) ? user.cosmeticInventory : [],
    equippedFrame: typeof user.equippedFrame === "string" ? user.equippedFrame : ""
  };
}

app.post("/api/shop/purchase", async (req, res) => {
  try {
    const authUser = verifyTelegramInitData(req.body && req.body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const itemId = String(req.body && req.body.itemId || "");
    const item = COSMETIC_SHOP[itemId];
    if (!item) return res.status(400).json({ ok: false, error: "INVALID_ITEM" });
    const user = db.users[String(Number(authUser.id))];
    if (!user) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });
    if (!Array.isArray(user.cosmeticInventory)) user.cosmeticInventory = [];
    if (user.cosmeticInventory.includes(itemId)) {
      return res.json({ ok: true, purchased: false, user: cosmeticUserPayload(user) });
    }
    const balance = Math.max(0, Number(user.points) || 0);
    if (balance < item.cost) return res.status(409).json({ ok: false, error: "INSUFFICIENT_POINTS" });
    user.points = balance - item.cost;
    user.cosmeticInventory.push(itemId);
    user.equippedFrame = itemId;
    await saveDb();
    return res.json({ ok: true, purchased: true, cost: item.cost, user: cosmeticUserPayload(user) });
  } catch (error) {
    console.error("Cosmetic purchase error:", error.message);
    return res.status(500).json({ ok: false, error: "SHOP_PURCHASE_ERROR" });
  }
});

app.post("/api/shop/equip", async (req, res) => {
  try {
    const authUser = verifyTelegramInitData(req.body && req.body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const itemId = String(req.body && req.body.itemId || "");
    if (!COSMETIC_SHOP[itemId]) return res.status(400).json({ ok: false, error: "INVALID_ITEM" });
    const user = db.users[String(Number(authUser.id))];
    if (!user) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });
    if (!Array.isArray(user.cosmeticInventory) || !user.cosmeticInventory.includes(itemId)) {
      return res.status(403).json({ ok: false, error: "ITEM_NOT_OWNED" });
    }
    user.equippedFrame = itemId;
    await saveDb();
    return res.json({ ok: true, purchased: false, user: cosmeticUserPayload(user) });
  } catch (error) {
    console.error("Cosmetic equip error:", error.message);
    return res.status(500).json({ ok: false, error: "SHOP_EQUIP_ERROR" });
  }
});

app.post("/api/user/progress", (req, res) => {
  try {
    const authUser = verifyTelegramInitData(req.body && req.body.initData);
    if (!authUser) return res.status(401).json({ ok: false, error: "INVALID_TELEGRAM_AUTH" });
    const user = db.users[String(Number(authUser.id))];
    if (!user) return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });
    const wins = Math.max(0, Number(user.wins) || 0);
    const losses = Math.max(0, Number(user.losses) || 0);
    const played = Math.max(0, Number(user.played) || (wins + losses));
    const rankSteps = [
      { wins: 0, name: "مبتدئ", icon: "⚽" },
      { wins: 3, name: "هاوٍ", icon: "🥉" },
      { wins: 10, name: "محترف", icon: "🥈" },
      { wins: 25, name: "نجم", icon: "🥇" },
      { wins: 50, name: "أسطورة", icon: "👑" }
    ];
    const rank = rankSteps.reduce((best, item) => wins >= item.wins ? item : best, rankSteps[0]);
    const achievements = [
      { id: "first_win", unlocked: wins >= 1 },
      { id: "five_wins", unlocked: wins >= 5 },
      { id: "ten_wins", unlocked: wins >= 10 },
      { id: "twenty_five", unlocked: wins >= 25 },
      { id: "fifty_wins", unlocked: wins >= 50 },
      { id: "hundred_matches", unlocked: played >= 100 }
    ];
    return res.json({ ok: true, user: { id: user.id, name: user.name || "لاعب", photoUrl: user.photoUrl || "", points: Number(user.points) || 0, wins, losses, played, rank, achievements } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "PROFILE_PROGRESS_ERROR" });
  }
});

app.get("/api/competition", (req, res) => {
  try {
    const w = ensureWeeklyCompetition();
    return res.json({ ok: true, round: Number(w.round)||1, startAt: Number(w.startAt), endAt: Number(w.endAt), serverNow: Date.now(), prizes: WEEKLY_PRIZES, leaderboard: getWeeklyLeaderboard() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "COMPETITION_ERROR" });
  }
});

app.get("/api/referrals/:userId", (req, res) => {
  const user = db.users[String(req.params.userId || "")];
  if (!user) return res.json({ ok: true, count: 0, points: 0 });
  return res.json({ ok: true, count: Array.isArray(user.referrals) ? user.referrals.length : 0, points: Number(user.referralPoints) || 0 });
});

app.get("/api/leaderboard", (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const list = Object.values(db.users)
      .sort((a, b) => (b.points || 0) - (a.points || 0))
      .slice(0, limit)
      .map((u) => ({
        userId: u.id,
        name: u.name || "لاعب",
        username: u.username || "",
        points: Number(u.points) || 0,
        wins: Number(u.wins) || 0,
        losses: Number(u.losses) || 0,
        played: Number(u.played) || ((Number(u.wins) || 0) + (Number(u.losses) || 0))
      }));
    return res.json({ ok: true, leaderboard: list });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "LEADERBOARD_ERROR" });
  }
});

app.get("/api/user/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "BAD_ID" });
  const joined = await isUserInGroup(id);
  const user = db.users[String(id)] || null;
  return res.json({
    ok: true,
    subscribed: joined,
    groupUrl: GROUP_URL,
    user: user ? { id: user.id, name: user.name, points: user.points } : null
  });
});


async function ensureWebhookOnStartup() {
  if (!BOT_TOKEN) return;
  const baseUrl = String(process.env.WEBHOOK_URL || APP_URL || "").trim().replace(/\/$/, "");
  if (!baseUrl) return;
  const targetWebhookUrl = baseUrl.endsWith("/webhook") ? baseUrl : `${baseUrl}/webhook`;
  try {
    const me = await telegramRequest("getMe", {});
    if (!me || !me.ok) {
      console.error("getMe failed on startup:", me && me.description ? me.description : "UNKNOWN_ERROR");
      return;
    }
    const info = await telegramRequest("getWebhookInfo", {});
    const currentUrl = info && info.result ? info.result.url : "";
    if (currentUrl !== targetWebhookUrl) {
      const setRes = await telegramRequest("setWebhook", {
        url: targetWebhookUrl,
        drop_pending_updates: false
      });
      console.log("Webhook sync result:", JSON.stringify(setRes));
    } else {
      console.log("Webhook already active:", currentUrl);
    }
  } catch (e) {
    console.error("Webhook sync error:", e.message);
  }
}


// Secure realtime relay: browser WSS -> this server -> private EMQX over MQTT/TLS.
const MQTT_HOST = String(process.env.MQTT_HOST || "").trim().replace(/^mqtts?:\/\//i, "").replace(/:\d+$/, "");
const MQTT_PORT = Number(process.env.MQTT_PORT || 8883);
const MQTT_USERNAME = String(process.env.MQTT_USERNAME || "").trim();
const MQTT_PASSWORD = String(process.env.MQTT_PASSWORD || "");
const MQTT_TOPIC_PREFIX = String(process.env.MQTT_TOPIC_PREFIX || "rashq_comp_bet_tg_v1").replace(/\/+$/, "");
let brokerClient = null;
let brokerReady = false;
const realtimeClients = new Set();
const realtimeServer = new WebSocket.Server({ noServer: true, maxPayload: 16384 });
const MAX_REALTIME_CLIENTS = 500;
const REALTIME_RATE_PER_SECOND = 45;

function startMqttBroker() {
  if (!MQTT_HOST || !MQTT_USERNAME || !MQTT_PASSWORD) {
    console.warn("Realtime relay disabled: MQTT_HOST/USERNAME/PASSWORD missing.");
    return;
  }
  brokerClient = mqtt.connect(`mqtts://${MQTT_HOST}:${MQTT_PORT}`, {
    username: MQTT_USERNAME, password: MQTT_PASSWORD,
    clientId: "kora_flick_render_" + crypto.randomBytes(6).toString("hex"),
    clean: true, connectTimeout: 12000, keepalive: 30,
    reconnectPeriod: 2500, resubscribe: true,
    rejectUnauthorized: true
  });
  brokerClient.on("connect", () => {
    brokerReady = false;
    brokerClient.subscribe(`${MQTT_TOPIC_PREFIX}/#`, { qos: 0 }, (err) => {
      if (err) {
        brokerReady = false;
        console.error("EMQX subscribe failed:", err.message);
        return;
      }
      brokerReady = true;
      console.log("Private EMQX connected (TLS) and realtime topic subscription is ready.");
    });
  });
  brokerClient.on("reconnect", () => { brokerReady = false; });
  brokerClient.on("close", () => { brokerReady = false; });
  brokerClient.on("error", (err) => console.error("EMQX connection error:", err.message));
  brokerClient.on("message", (topic, payload) => {
    for (const client of realtimeClients) {
      if (client.readyState !== WebSocket.OPEN || !client.subscriptions) continue;
      for (const filter of client.subscriptions) {
        if (mqttTopicMatches(filter, topic)) {
          try { client.send(JSON.stringify({ type: "message", topic, payload: payload.toString("utf8") })); } catch (_) {}
          break;
        }
      }
    }
  });
}
function mqttTopicMatches(filter, topic) {
  const f = String(filter).split("/");
  const t = String(topic).split("/");
  for (let n = 0; n < f.length; n++) {
    if (f[n] === "#") return true;
    if (n >= t.length || (f[n] !== "+" && f[n] !== t[n])) return false;
  }
  return f.length === t.length;
}
function validRealtimeTopic(topic) {
  return typeof topic === "string" && topic.length <= 180 &&
    topic.startsWith(MQTT_TOPIC_PREFIX + "/") &&
    !topic.includes("+") && !topic.includes("#") &&
    !topic.includes("..");
}
function getRealtimeChallenge(roomCode) {
  if (!/^[A-Z0-9]{4,12}$/.test(String(roomCode))) return null;
  return challenges.get(String(roomCode)) || null;
}
function isAcceptedRoomParticipant(roomCode, userId) {
  const challenge = getRealtimeChallenge(roomCode);
  const uid = Number(userId);
  return Boolean(challenge && ["accepted", "started"].includes(challenge.status) &&
    Number.isSafeInteger(uid) && uid > 0 &&
    (uid === Number(challenge.creatorId) || uid === Number(challenge.acceptedById)));
}
function canSubscribeRealtimeRoom(roomCode, userId) {
  const challenge = getRealtimeChallenge(roomCode);
  const uid = Number(userId);
  if (!challenge || !Number.isSafeInteger(uid) || uid <= 0) return false;
  if (isAcceptedRoomParticipant(roomCode, uid)) return true;
  // Open challenges are visible only to their creator; accepted rooms are participants-only.
  return challenge.status === "open" && uid === Number(challenge.creatorId);
}
function attachRealtime(server) {
  server.on("upgrade", (request, socket, head) => {
    let pathname = "";
    try { pathname = new URL(request.url, "http://localhost").pathname; } catch (_) {}
    if (pathname !== "/realtime") { socket.destroy(); return; }
    realtimeServer.handleUpgrade(request, socket, head, (ws) => realtimeServer.emit("connection", ws, request));
  });
  realtimeServer.on("connection", (ws) => {
    if (realtimeClients.size >= MAX_REALTIME_CLIENTS || !brokerReady) {
      ws.close(1013, brokerReady ? "capacity" : "broker unavailable");
      return;
    }
    ws.isAuthenticated = false;
    ws.subscriptions = new Set();
    ws.rateWindow = Date.now();
    ws.rateCount = 0;
    const authTimer = setTimeout(() => { if (!ws.isAuthenticated) ws.close(4401, "authentication required"); }, 7000);
    ws.on("message", (raw) => {
      if (raw.length > 16384) { ws.close(1009, "message too large"); return; }
      const now = Date.now();
      if (now - ws.rateWindow >= 1000) { ws.rateWindow = now; ws.rateCount = 0; }
      if (++ws.rateCount > REALTIME_RATE_PER_SECOND) { ws.close(1008, "rate limit"); return; }
      let packet;
      try { packet = JSON.parse(raw.toString()); } catch (_) { ws.close(1003, "invalid json"); return; }
      if (!ws.isAuthenticated) {
        if (!packet || packet.type !== "auth" || typeof packet.initData !== "string" || typeof packet.peerId !== "string" || !/^P[A-Z0-9]{4,20}$/.test(packet.peerId)) {
          ws.close(4401, "invalid authentication"); return;
        }
        const user = verifyTelegramInitData(packet.initData);
        if (!user) { ws.close(4401, "telegram authentication failed"); return; }
        ws.userId = String(user.id);
        ws.peerId = packet.peerId;
        ws.isAuthenticated = true;
        clearTimeout(authTimer);
        realtimeClients.add(ws);
        ws.send(JSON.stringify({ type: "ready", userId: ws.userId }));
        return;
      }
      if (!packet || typeof packet.type !== "string") return;
      if (packet.type === "subscribe" || packet.type === "unsubscribe") {
        const topic = packet.topic;
        if (!validRealtimeTopic(topic)) return;
        const parts = topic.slice(MQTT_TOPIC_PREFIX.length + 1).split("/");
        if (parts[0] === "direct" && parts[1] !== ws.peerId) {
          ws.send(JSON.stringify({ type: "error", message: "forbidden topic" })); return;
        }
        if (parts[0] === "room" && (parts.length !== 2 || !canSubscribeRealtimeRoom(parts[1], ws.userId))) {
          ws.send(JSON.stringify({ type: "error", message: "room access denied" })); return;
        }
        if (packet.type === "subscribe") ws.subscriptions.add(topic);
        else ws.subscriptions.delete(topic);
        if (packet.type === "subscribe") ws.send(JSON.stringify({ type: "subscribed", topic }));
        return;
      }
      if (packet.type === "publish") {
        const topic = packet.topic;
        if (!validRealtimeTopic(topic) || typeof packet.payload !== "string" || packet.payload.length > 12000) return;
        let body;
        try { body = JSON.parse(packet.payload); } catch (_) { return; }
        if (!body || typeof body !== "object" || Array.isArray(body)) return;
        if (body.sender !== undefined && String(body.sender) !== ws.peerId) return;
        const parts = topic.slice(MQTT_TOPIC_PREFIX.length + 1).split("/");
        if (parts[0] === "lobby") {
          if (parts.length !== 1 || (body.id && String(body.id) !== ws.peerId)) return;
          if (body.type === "seek") {
            const seekRoomCode = String(body.roomCode || "").toUpperCase();
            const seekChallenge = getRealtimeChallenge(seekRoomCode);
            const seekStake = Number(body.stake);
            if (!seekChallenge || seekChallenge.status !== "open" ||
                Number(seekChallenge.creatorId) !== Number(ws.userId) ||
                !Number.isSafeInteger(seekStake) || seekStake !== Number(seekChallenge.stake) ||
                !ALLOWED_STAKES.has(seekStake)) {
              ws.send(JSON.stringify({ type: "error", message: "invalid matchmaking presence" }));
              return;
            }
            ws.seekPresence = { roomCode: seekRoomCode, stake: seekStake, updatedAt: Date.now() };
          }
        } else if (parts[0] === "direct") {
          if (parts.length !== 2 || parts[1] === ws.peerId || body.type !== "match_found" || !/^[A-Z0-9]{4,12}$/.test(String(body.roomCode || ""))) return;
          const target = [...realtimeClients].find((client) => client.isAuthenticated && client.peerId === parts[1] && client.readyState === WebSocket.OPEN);
          const challenge = getRealtimeChallenge(body.roomCode);
          const targetSeek = target && target.seekPresence;
          const authorizedOpenInvite = challenge && challenge.status === "open" &&
            Number(challenge.creatorId) === Number(ws.userId) &&
            Number(target && target.userId) > 0 && Number(target.userId) !== Number(ws.userId) &&
            targetSeek && Date.now() - Number(targetSeek.updatedAt) <= 5000 &&
            Number(targetSeek.stake) === Number(challenge.stake) &&
            Number(body.stake) === Number(challenge.stake) &&
            /^[A-Z0-9]{4,12}$/.test(String(targetSeek.roomCode || ""));
          const authorizedAcceptedMatch = target &&
            isAcceptedRoomParticipant(body.roomCode, ws.userId) &&
            isAcceptedRoomParticipant(body.roomCode, target.userId);
          if (!target || (!authorizedOpenInvite && !authorizedAcceptedMatch)) {
            ws.send(JSON.stringify({ type: "error", message: "direct match not authorized" })); return;
          }
        } else if (parts[0] === "room") {
          if (parts.length !== 2 || !isAcceptedRoomParticipant(parts[1], ws.userId)) {
            ws.send(JSON.stringify({ type: "error", message: "room access denied" })); return;
          }
        } else return;
        if (!brokerReady || !brokerClient) { ws.send(JSON.stringify({ type: "error", message: "broker unavailable" })); return; }
        brokerClient.publish(topic, packet.payload, { qos: 0, retain: false }, (err) => {
          if (err && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", message: "publish failed" }));
        });
      }
    });
    ws.on("close", () => { clearTimeout(authTimer); realtimeClients.delete(ws); });
    ws.on("error", () => { clearTimeout(authTimer); realtimeClients.delete(ws); });
  });
}

async function startServer() {
  try {
    await initializeDatabase();
  } catch (error) {
    console.error("Database initialisation failed:", error.message);
    if (dbPool) await dbPool.end().catch(() => {});
    process.exit(1);
    return;
  }

  const httpServer = http.createServer(app);
  attachRealtime(httpServer);
  startMqttBroker();
  httpServer.listen(process.env.PORT || 3000, () => {
    console.log("Server running");
    setTimeout(() => removeOldGroupLeaderboard().catch(() => {}), 1500);
    setInterval(() => {
      try { ensureWeeklyCompetition(); }
      catch (error) { console.error("Weekly settlement error:", error.message); }
    }, 60 * 1000);
    ensureWebhookOnStartup().catch(() => {});
  });
}

startServer();
