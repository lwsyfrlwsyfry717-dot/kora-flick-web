const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "64kb" }));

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
const BALANCE_RESET_VERSION = "reset_6_once_2026_12_25";

const DB_PATH = path.join(__dirname, "db.json");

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
  balanceResetVersion: null,
  verificationCodes: {},
  botVerificationCodes: {}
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

function loadDb() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const raw = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
      if (raw && typeof raw === "object") {
        db.users = raw.users && typeof raw.users === "object" ? raw.users : {};
        db.groupBoard = raw.groupBoard && typeof raw.groupBoard === "object"
          ? raw.groupBoard
          : { chatId: null, messageId: null };
        db.challenges = raw.challenges && typeof raw.challenges === "object"
          ? raw.challenges
          : {};
        db.weeklyCompetition = raw.weeklyCompetition && typeof raw.weeklyCompetition === "object"
          ? raw.weeklyCompetition
          : null;
        db.verificationCodes = raw.verificationCodes && typeof raw.verificationCodes === "object"
          ? raw.verificationCodes
          : {};
        db.botVerificationCodes = raw.botVerificationCodes && typeof raw.botVerificationCodes === "object"
          ? raw.botVerificationCodes
          : {};
        // Existing accounts remain active; only accounts created after this release require verification.
        for (const u of Object.values(db.users)) {
          if (u && typeof u === "object" && typeof u.botVerified !== "boolean") u.botVerified = true;
        }
        for (const [cCode, cData] of Object.entries(db.challenges)) {
          if (cData && typeof cData === "object") challenges.set(cCode, cData);
        }
        if (raw.balanceResetVersion !== BALANCE_RESET_VERSION) {
          for (const u of Object.values(db.users)) {
            if (u && typeof u === "object") {
              u.points = STARTING_POINTS;
              u.welcomeBonusClaimed = true;
            }
          }
          db.balanceResetVersion = BALANCE_RESET_VERSION;
          saveDb();
        }
      }
    }
  } catch (e) {
    console.error("DB load error:", e.message);
  }
}

function saveDb() {
  try {
    db.challenges = Object.fromEntries(challenges.entries());
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), "utf8");
  } catch (e) {
    console.error("DB save error:", e.message);
  }
}

loadDb();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (req, res) => res.status(200).json({ ok: true, service: "kora-flick-api" }));
app.get("/health", (req, res) => res.status(200).json({ ok: true, service: "kora-flick-api", timestamp: Date.now() }));

const INDEX_HTML_PATH = path.join(__dirname, "index.html");
app.use(express.static(__dirname, { index: false }));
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
      if (data.status !== "finished" && data.messageId && BOT_TOKEN) {
        telegramRequest("deleteMessage", { chat_id: CHAT_ID, message_id: data.messageId })
          .catch((err) => console.error("Expired challenge message delete failed:", err.message));
      }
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

// فحص دوري يحذف رسائل التحديات المنتهية حتى لو لم تصل طلبات API جديدة.
setInterval(cleanupChallenges, 30 * 1000);

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_PRIZES = [300, 150, 50];
function ensureWeeklyCompetition() {
  const now = Date.now();
  let w = db.weeklyCompetition;
  if (!w || !Number(w.startAt) || !Number(w.endAt)) {
    // Anchor rounds to Monday 00:00 UTC so a Render restart/deploy cannot
    // reset the countdown to a fresh seven days.
    const WEEK_ANCHOR_UTC = Date.UTC(2024, 0, 1); // Monday
    const elapsedWeeks = Math.max(0, Math.floor((now - WEEK_ANCHOR_UTC) / WEEK_MS));
    const startAt = WEEK_ANCHOR_UTC + elapsedWeeks * WEEK_MS;
    w = db.weeklyCompetition = { round: elapsedWeeks + 1, startAt, endAt: startAt + WEEK_MS, scores: {}, lastSettlement: null };
    saveDb();
  }
  let settled = false;
  while (now >= Number(w.endAt)) {
    const finishedRound = Number(w.round) || 1;
    const ranked = Object.entries(w.scores || {})
      .map(([rawId, pts]) => {
        const id = String(Number(rawId));
        const user = db.users[id] || {};
        return { id, score: Number(pts) || 0, wins: Number(user.wins) || 0 };
      })
      .filter(row => Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0 && row.score > 0)
      .sort((a, b) => (b.score - a.score) || (b.wins - a.wins) || (Number(a.id) - Number(b.id)));
    const winners = [];
    ranked.slice(0, 3).forEach(({ id, score }, i) => {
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
const WEEKLY_PARTICIPANT_LIMIT = 100;
function addWeeklyPoints(userId, amount) {
  const w = ensureWeeklyCompetition();
  const numericId = Number(userId);
  const key = Number.isSafeInteger(numericId) && numericId > 0 ? String(numericId) : "";
  const pointsToAdd = Math.max(0, Number(amount) || 0);
  if (!key || pointsToAdd <= 0) return false;
  const participant = db.users[key];
  if (!participant) return false;

  // لا نسمح بتجاوز 100 حساب في الجولة، مع السماح للمشاركين الحاليين بزيادة نقاطهم.
  if (!Object.prototype.hasOwnProperty.call(w.scores || {}, key) && Object.keys(w.scores || {}).length >= WEEKLY_PARTICIPANT_LIMIT) {
    return false;
  }
  w.scores[key] = Math.max(0, Number(w.scores[key]) || 0) + pointsToAdd;
  saveDb();
  return true;
}
function getWeeklyLeaderboard() {
  const w = ensureWeeklyCompetition();
  const unique = new Map();
  for (const [rawId, rawPoints] of Object.entries(w.scores || {})) {
    const id = Number(rawId);
    const points = Math.max(0, Number(rawPoints) || 0);
    if (!Number.isSafeInteger(id) || id <= 0 || points <= 0) continue;
    const key = String(id);
    const u = db.users[key] || {};
    const entry = {
      userId: id,
      name: u.name || "لاعب",
      points,
      wins: Number(u.wins) || 0,
      losses: Number(u.losses) || 0,
      played: Number(u.played) || 0
    };
    const previous = unique.get(key);
    if (!previous || entry.points > previous.points) unique.set(key, entry);
  }
  return Array.from(unique.values())
    .sort((a, b) => (b.points - a.points) || (b.wins - a.wins) || (a.userId - b.userId))
    .slice(0, 14);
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
      botVerified: false,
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

function makeBotVerificationHash(userId, code) {
  return crypto.createHash("sha256").update(`${userId}:${code}:${BOT_TOKEN}`).digest("hex");
}

async function sendBotVerificationCode(user, chatId) {
  const id = String(user.id);
  const now = Date.now();
  const old = db.botVerificationCodes[id];
  if (old && Number(old.resendAt) > now) {
    const wait = Math.ceil((Number(old.resendAt) - now) / 1000);
    await telegramRequest("sendMessage", {
      chat_id: chatId,
      text: `🔐 حسابك يحتاج إلى تفعيل لمرة واحدة.
لقد أرسلنا لك رمز تحقق بالفعل. انتظر ${wait} ثانية قبل طلب رمز جديد، ثم أرسل الرمز هنا.`
    }).catch(() => {});
    return;
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.botVerificationCodes[id] = {
    hash: makeBotVerificationHash(id, code),
    expiresAt: now + 10 * 60 * 1000,
    resendAt: now + 60 * 1000,
    attempts: 0
  };
  saveDb();
  const sent = await telegramRequest("sendMessage", {
    chat_id: chatId,
    text: `👋 أهلاً بك في بوت كورة فليك!

🔐 لتفعيل حسابك لأول مرة، أرسل رمز التحقق التالي في هذه المحادثة:

<code>${code}</code>

⏳ صلاحية الرمز 10 دقائق.
🛡️ لا تشارك الرمز مع أي شخص. لن نطلبه منك مرة أخرى بعد نجاح التفعيل.`,
    parse_mode: "HTML"
  }).catch(() => null);
  if (!sent || !sent.ok) {
    delete db.botVerificationCodes[id];
    saveDb();
    console.error("Bot verification code delivery failed:", sent && sent.description ? sent.description : "unknown error");
    await telegramRequest("sendMessage", {
      chat_id: chatId,
      text: "⚠️ تعذر إرسال رمز التحقق حالياً. تأكد أنك بدأت محادثة خاصة مع البوت ثم أرسل /start من جديد بعد قليل."
    }).catch(() => {});
  }
}

async function completeBotVerification(user, chatId) {
  user.botVerified = true;
  user.botVerifiedAt = Date.now();
  delete db.botVerificationCodes[String(user.id)];

  // Award a referral bonus only after the invited account has completed verification.
  const referrerId = String(user.referredBy || "");
  const referrer = referrerId ? db.users[referrerId] : null;
  if (referrer && Number(referrerId) !== Number(user.id)) {
    referrer.referrals = Array.isArray(referrer.referrals) ? referrer.referrals : [];
    if (!referrer.referrals.includes(String(user.id))) {
      referrer.referrals.push(String(user.id));
      referrer.points = Math.max(0, Number(referrer.points) || 0) + 20;
      referrer.referralPoints = Math.max(0, Number(referrer.referralPoints) || 0) + 20;
      await telegramRequest("sendMessage", {
        chat_id: Number(referrerId),
        text: `🎉 انضم صديق جديد عبر رابط دعوتك وأكمل التحقق!\n💰 تمت إضافة 20 نقطة إلى رصيدك.\n🪙 رصيدك الآن: ${referrer.points} نقطة`
      }).catch(() => {});
    }
  }
  saveDb();
  await telegramRequest("sendMessage", {
    chat_id: chatId,
    text: "✅ تم التحقق من حسابك وتفعيله بنجاح! لن تحتاج إلى هذا الرمز مرة أخرى.\n\nأهلاً بك في كورة فليك ⚽",
    reply_markup: buildMainMenuKeyboard(user)
  }).catch(() => {});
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
setTimeout(() => removeOldGroupLeaderboard().catch(() => {}), 1500);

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
      [buildGroupGameLaunchButton("🎮 دخول البوت واللعبة", "play")],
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


function buildGroupGameLaunchButton(text, startParam) {
  const cleanParam = String(startParam || "play").trim();
  return {
    text,
    url: `https://t.me/${BOT_USERNAME}?startapp=${encodeURIComponent(cleanParam || "play")}`
  };
}

function getReferralLink(userId) {
  return `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
}

function buildMainMenuText(user) {
  const referralCount = Array.isArray(user.referrals) ? user.referrals.length : 0;
  const referralLink = getReferralLink(user.id);
  const claimedToday = user.dailyGiftDate === getDailyDateKey();
  return sanitizeUtf8([
    "╔════════════════════════════╗",
    "⚽  كــورة فــلــيــك | KORA FLICK  ⚽",
    "╚════════════════════════════╝",
    "",
    `👤 اللاعب: ${sanitizeUtf8(user.name || "لاعب")}`,
    `🆔 الآيدي: ${user.id}`,
    `💎 رصيدك: ${Number(user.points) || 0} نقطة`,
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    `👥 أصدقاؤك المدعوون: ${referralCount}`,
    `🏅 نقاط الإحالات المكتسبة: ${Number(user.referralPoints) || 0} نقطة`,
    `🎁 الهدية اليومية: ${claimedToday ? "تم استلامها اليوم ✅" : "+3 نقاط متاحة مرة كل يوم"}`,
    "",
    "🔗 رابط الإحالة الخاص بك:",
    referralLink,
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    "اختر الخدمة التي تريدها من الأزرار بالأسفل 👇"
  ].join("\n"));
}

function buildFreePointsKeyboard(user) {
  const referralLink = getReferralLink(user.id);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(referralLink)}&text=${encodeURIComponent("⚽ انضم إلى كورة فليك والعب معي!")}`;
  const claimedToday = user.dailyGiftDate === getDailyDateKey();
  return {
    inline_keyboard: [
      [
        { text: claimedToday ? "✅ الهدية مستلمة" : "🎁 الهدية اليومية +3", callback_data: "daily_gift" },
        { text: "👥 مشاركة الدعوة", url: shareUrl }
      ],
      [
        { text: "🔗 فتح رابط الإحالة", url: referralLink },
        { text: "🔄 تحديث", callback_data: "free_points" }
      ],
      [
        { text: "⬅️ رجوع للقائمة", callback_data: "refresh_me" }
      ]
    ]
  };
}

function buildFreePointsText(user) {
  const referralCount = Array.isArray(user.referrals) ? user.referrals.length : 0;
  const referralLink = getReferralLink(user.id);
  const claimedToday = user.dailyGiftDate === getDailyDateKey();
  return sanitizeUtf8([
    "╔════════════════════════════╗",
    "🎁  نـقـاط مـجـانـيـة | KORA FLICK  🎁",
    "╚════════════════════════════╝",
    "",
    `💎 رصيدك الحالي: ${Number(user.points) || 0} نقطة`,
    `🎁 الهدية اليومية: ${claimedToday ? "تم استلامها اليوم ✅" : "+3 نقاط متاحة الآن"}`,
    `👥 المدعوون: ${referralCount} | 🏅 نقاط الإحالات: ${Number(user.referralPoints) || 0}`,
    "",
    "🔗 رابط الإحالة الخاص بك:",
    referralLink,
    "",
    "اختر طريقة الحصول على النقاط من الأزرار بالأسفل 👇"
  ].join("\n"));
}

function buildMainMenuKeyboard(user) {
  return {
    inline_keyboard: [
      [buildGameLaunchButton("🎮 دخول اللعبة", "play")],
      [
        { text: "🎁 نقاط مجانية", callback_data: "free_points" },
        { text: "💸 تحويل النقاط", callback_data: "transfer_start" }
      ],
      [
        { text: "📩 التواصل مع الإدارة", callback_data: "contact_start" },
        { text: "💬 جروب اللعبة", url: GROUP_URL }
      ],
      [
        { text: "🔄 تحديث الحساب", callback_data: "refresh_me" }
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
          saveDb();
        }
      }

      const startPayloadForJoin = text.startsWith("/start ") ? text.split(" ").slice(1).join(" ").trim() : "";
      const joined = await isUserInGroup(from.id);
      if (!joined) {
        await sendForceJoinMessage(chatId, null, startPayloadForJoin);
        return res.sendStatus(200);
      }

      const user = ensureUser(from);
      const session = userSessions.get(from.id);
      const isStartCommand = text === "/start" || text.startsWith("/start ") || text === "بدء الاستخدام" || text.toLowerCase() === "start";

      // One-time bot-wide verification for newly registered users, independent of the weekly competition.
      if (user.botVerified !== true) {
        if (isStartCommand) {
          const payload = text.includes(" ") ? text.split(" ").slice(1).join(" ").trim() : "";
          if (payload.startsWith("ref_") && !user.referredBy) {
            const referrerId = String(payload.slice(4)).replace(/[^0-9]/g, "").slice(0, 24);
            if (referrerId && Number(referrerId) !== Number(from.id) && db.users[referrerId]) user.referredBy = referrerId;
          }
          userSessions.delete(from.id);
          saveDb();
          await sendBotVerificationCode(user, chatId);
          return res.sendStatus(200);
        }

        const pending = db.botVerificationCodes[String(from.id)];
        if (pending && Number(pending.blockedUntil) > Date.now()) {
          const wait = Math.ceil((Number(pending.blockedUntil) - Date.now()) / 1000);
          await telegramRequest("sendMessage", { chat_id: chatId, text: `🔒 تم إيقاف المحاولات مؤقتاً. حاول بعد ${wait} ثانية.` }).catch(() => {});
          return res.sendStatus(200);
        }
        if (/^\d{6}$/.test(text)) {
          if (!pending) {
            await telegramRequest("sendMessage", { chat_id: chatId, text: "❌ لا يوجد رمز تحقق نشط. أرسل /start للحصول على رمز جديد." }).catch(() => {});
            return res.sendStatus(200);
          }
          if (Number(pending.expiresAt) < Date.now()) {
            delete db.botVerificationCodes[String(from.id)]; saveDb();
            await telegramRequest("sendMessage", { chat_id: chatId, text: "⌛ انتهت صلاحية الرمز. أرسل /start للحصول على رمز جديد." }).catch(() => {});
            return res.sendStatus(200);
          }
          if ((Number(pending.attempts) || 0) >= 5) {
            pending.blockedUntil = Date.now() + 60 * 1000;
            saveDb();
            await telegramRequest("sendMessage", { chat_id: chatId, text: "🔒 تجاوزت عدد المحاولات المسموح. انتظر دقيقة ثم أرسل /start لطلب رمز جديد." }).catch(() => {});
            return res.sendStatus(200);
          }
          const supplied = Buffer.from(makeBotVerificationHash(String(from.id), text), "hex");
          const expected = Buffer.from(String(pending.hash || ""), "hex");
          pending.attempts = (Number(pending.attempts) || 0) + 1;
          if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            if (pending.attempts >= 5) pending.blockedUntil = Date.now() + 60 * 1000;
            saveDb();
            await telegramRequest("sendMessage", { chat_id: chatId, text: pending.attempts >= 5 ? "🔒 الرمز غير صحيح. تجاوزت المحاولات الخمس؛ انتظر دقيقة ثم أرسل /start لطلب رمز جديد." : `❌ الرمز غير صحيح. المحاولات المتبقية: ${Math.max(0, 5 - pending.attempts)}.` }).catch(() => {});
            return res.sendStatus(200);
          }
          await completeBotVerification(user, chatId);
          return res.sendStatus(200);
        }

        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: "🔐 قبل استخدام بوت كورة فليك، أكمل التحقق لمرة واحدة. أرسل /start ليصلك رمز من 6 أرقام، ثم أرسل الرمز هنا في نفس المحادثة."
        }).catch(() => {});
        return res.sendStatus(200);
      }

      if (text === "/start" || text.startsWith("/start ") || text === "بدء الاستخدام" || text.toLowerCase() === "start") {
        userSessions.delete(from.id);
        const startPayload = text.includes(" ") ? text.split(" ").slice(1).join(" ").trim() : "";

        if (startPayload.startsWith("ref_")) {
          const referrerId = String(startPayload.slice(4)).replace(/[^0-9]/g, "").slice(0, 24);
          const referrer = referrerId ? db.users[referrerId] : null;
          if (referrer && Number(referrerId) !== Number(from.id) && !user.referredBy) {
            user.referredBy = referrerId;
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
          // Do NOT deduct points on accept; points are only deducted if a player leaves/loses after accept.
          ch.status = "accepted";
          ch.acceptedBy = sanitizeName([from.first_name, from.last_name].filter(Boolean).join(" ") || user.name);
          ch.acceptedById = Number(from.id);
          ch.stakeDeducted = false;
          ch.updatedAt = Date.now();
          saveDb();
          const safeCreatorName = sanitizeUtf8(ch.playerName || "لاعب");
          const safeAcceptorName = sanitizeUtf8(ch.acceptedBy || "لاعب");
          const groupText = sanitizeUtf8([
            `⚔️ ${safeAcceptorName} قبل تحدي ${safeCreatorName}!`,
            "",
            "🟡 تم قبول التحدي، بانتظار اتصال اللاعبين وبدء المباراة...",
            `💰 مبلغ الرهان: ${stake} نقطة`
          ].join("\n"));
          const groupMarkup = {
            inline_keyboard: [
              [buildGroupGameLaunchButton("👁️ مشاهدة المباراة", `watch_${roomCode}_${stake}`)],
              [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
            ]
          };
          // Reply immediately to the acceptor, and update the group message in parallel for instant acceptance.
          const replyPromise = telegramRequest("sendMessage", {
            chat_id: chatId,
            text: `✅ تم قبول التحدي بنجاح!\n🪙 رصيدك الحالي: ${user.points} نقطة (لن تُخصم النقاط إلا عند الخسارة أو الخروج بعد قبول الخصم)\n\nاستعد للمباراة ⚽`,
            reply_markup: { inline_keyboard: [[buildGameLaunchButton("🎮 الانتقال إلى اللعب الآن", `join_${roomCode}_${stake}`)]] }
          }).catch(() => null);
          const groupUpdatePromise = replaceGroupChallengeMessage(ch, groupText, groupMarkup)
            .then(() => { saveDb(); })
            .catch(() => null);
          await Promise.all([replyPromise, groupUpdatePromise]);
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
                  [buildGameLaunchButton("⚔️ الدخول للتحدي الآن", `join_${roomCode}_${ch.stake || stake}`)],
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
                  [buildGameLaunchButton("⚔️ الدخول للتحدي الآن", `join_${roomCode}_${ch.stake || stake}`)],
                  [{ text: "🏠 القائمة الرئيسية", callback_data: "refresh_me" }]
                ]
              }
            }).catch((err) => console.error("Join challenge fallback card failed:", err));
            return res.sendStatus(200);
          }
        }

        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: buildMainMenuText(user),
          reply_markup: buildMainMenuKeyboard(user)
        });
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
      if (user.botVerified !== true) {
        await sendBotVerificationCode(user, from.id);
        return res.sendStatus(200);
      }

      if (data === "check_sub" || data === "refresh_me" || data === "cancel_session" || data === "cancel_transfer") {
        userSessions.delete(from.id);
        if (data === "check_sub") {
          await telegramRequest("answerCallbackQuery", {
            callback_query_id: cq.id,
            text: "✅ تم التحقق من اشتراكك بنجاح!",
            show_alert: false
          }).catch(() => {});
        }
        const edited = await telegramRequest("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildMainMenuText(user),
          reply_markup: buildMainMenuKeyboard(user)
        }).catch(() => null);
        if (!edited || !edited.ok) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: buildMainMenuText(user),
            reply_markup: buildMainMenuKeyboard(user)
          }).catch(() => {});
        }
        return res.sendStatus(200);
      }

      if (data === "free_points") {
        const edited = await telegramRequest("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildFreePointsText(user),
          disable_web_page_preview: true,
          reply_markup: buildFreePointsKeyboard(user)
        }).catch(() => null);
        if (!edited || !edited.ok) {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: buildFreePointsText(user),
            disable_web_page_preview: true,
            reply_markup: buildFreePointsKeyboard(user)
          }).catch(() => {});
        }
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
        await telegramRequest("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildFreePointsText(user),
          disable_web_page_preview: true,
          reply_markup: buildFreePointsKeyboard(user)
        }).catch(async () => {
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: buildFreePointsText(user),
            disable_web_page_preview: true,
            reply_markup: buildFreePointsKeyboard(user)
          }).catch(() => {});
        });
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
        db.users[String(userId)] = { id: userId, name: playerName, username: authUser.username || "", points: STARTING_POINTS, welcomeBonusClaimed: true, botVerified: false, createdAt: Date.now() };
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
    const acceptBotUrl = `https://t.me/${BOT_USERNAME}?startapp=accept_${roomCode}`;

    const safePlayerName = sanitizeUtf8(playerName || "لاعب");
    const text = sanitizeUtf8([
      `⚔️ ${safePlayerName} يريد اللعب ويطلب خصمًا قويًا!`,
      "",
      `💰 مبلغ الرهان: ${stake} نقطة`,
      `🏆 الجائزة: ${prize} نقطة`,
      "",
      "تحدٍ 1vs1 بلعبة كرة الفليك ⚽"
    ].join("\n"));

    const j = await telegramRequest("sendMessage", {
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [{ text: "⚔️ قبول التحدي", url: acceptBotUrl }],
          [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
        ]
      }
    });

    if (!j.ok) {
      return res.status(502).json({ ok: false, error: j.description || "TELEGRAM_ERROR" });
    }

    const messageId = j.result && j.result.message_id ? j.result.message_id : null;
    challenges.set(roomCode, {
      playerName: safePlayerName,
      creatorId: userId,
      stake,
      stakeDeducted: false,
      messageId,
      status: "open",
      acceptedBy: null,
      acceptedById: null,
      settledAt: null,
      updatedAt: Date.now()
    });
    saveDb();

    return res.json({ ok: true, message_id: messageId });
  } catch (e) {
    const isAbort = e && e.name === "AbortError";
    return res.status(isAbort ? 504 : 500).json({
      ok: false,
      error: isAbort ? "TELEGRAM_TIMEOUT" : e.message || "SERVER_ERROR"
    });
  }
});

app.post("/api/challenge/cancel", (req, res) => {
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
    saveDb();
    if (ch.messageId) {
      awaitCancelMessage(ch.messageId).catch((err) => console.error("Cancelled challenge message delete failed:", err.message));
    }
    return res.json({ ok: true, refunded: ch.stakeDeducted ? (Number(ch.stake) || 0) : 0, points: owner.points });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "CANCEL_ERROR" });
  }
});

async function replaceGroupChallengeMessage(ch, text, replyMarkup) {
  if (!BOT_TOKEN || !ch) return null;

  // Prefer editing the existing group post. This avoids deleting the challenge
  // if Telegram rejects the replacement message or its inline keyboard.
  if (ch.messageId) {
    const edited = await telegramRequest("editMessageText", {
      chat_id: CHAT_ID,
      message_id: ch.messageId,
      text,
      disable_web_page_preview: true,
      reply_markup: replyMarkup
    }).catch((err) => {
      console.error("Challenge message edit failed:", err.message);
      return null;
    });
    if (edited && edited.ok) return ch.messageId;
  }

  // If editing is impossible (for example, the old message is not editable),
  // send the replacement first, then remove the old post only after success.
  const oldMessageId = ch.messageId;
  const sent = await telegramRequest("sendMessage", {
    chat_id: CHAT_ID,
    text,
    disable_web_page_preview: true,
    reply_markup: replyMarkup
  }).catch((err) => {
    console.error("Challenge replacement send failed:", err.message);
    return null;
  });

  if (sent && sent.ok && sent.result && sent.result.message_id) {
    ch.messageId = sent.result.message_id;
    if (oldMessageId && oldMessageId !== ch.messageId) {
      await telegramRequest("deleteMessage", {
        chat_id: CHAT_ID,
        message_id: oldMessageId
      }).catch(() => null);
    }
    return sent.result.message_id;
  }

  console.error("Challenge message was not updated:", sent && sent.description);
  return null;
}

async function awaitCancelMessage(messageId) {
  if (!BOT_TOKEN || !messageId) return;
  // احذف رسالة التحدي بدلاً من استبدالها برسالة انتهاء المهلة.
  return telegramRequest("deleteMessage", { chat_id: CHAT_ID, message_id: messageId });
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
    if (ch.status !== "open") {
      return res.status(409).json({ ok: false, error: "CHALLENGE_NOT_OPEN", status: ch.status });
    }
    if (!acceptorId || !Number.isSafeInteger(acceptorId) || acceptorId <= 0) {
      return res.status(400).json({ ok: false, error: "ACCEPTOR_ID_REQUIRED" });
    }
    if (ch.creatorId && Number(ch.creatorId) === acceptorId) {
      return res.status(400).json({ ok: false, error: "CANNOT_ACCEPT_OWN_CHALLENGE" });
    }
    if (!db.users[String(acceptorId)]) {
      db.users[String(acceptorId)] = { id: acceptorId, name: acceptorName, username: "", points: STARTING_POINTS, welcomeBonusClaimed: true, botVerified: false, createdAt: Date.now() };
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
      `⚔️ ${safeAcceptor} قبل تحدي ${safePlayer}!`,
      "",
      "🔴 المباراة جارية الآن...",
      `🪙 الرهان: ${ch.stake} نقطة`
    ].join("\n"));

    const acceptMarkup = {
      inline_keyboard: [
        [buildGroupGameLaunchButton("👁️ مشاهدة المباراة", `watch_${roomCode}_${ch.stake}`)],
        [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
      ]
    };

    // Persist and answer the accepting player immediately. Telegram message editing
    // is deliberately moved off the critical request path to avoid slow acceptance.
    saveDb();
    if (BOT_TOKEN) {
      replaceGroupChallengeMessage(ch, updatedText, acceptMarkup)
        .catch(err => console.error("Accepted challenge group update failed:", err.message));
    }

    return res.json({ ok: true, status: "accepted", acceptedBy: acceptorName, stake: Number(ch.stake) || 0, roomCode, watchUrl });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "ACCEPT_ERROR" });
  }
});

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
    if (ch.status === "finished") {
      return res.status(200).json({ ok: true, status: "finished", deduplicated: true, prize: ch.prize || 0 });
    }
    if (ch.status !== "accepted" || !ch.creatorId || !ch.acceptedById) {
      return res.status(409).json({ ok: false, error: "MATCH_NOT_ACCEPTED" });
    }
    const participants = new Set([Number(ch.creatorId), Number(ch.acceptedById)]);
    if (!participants.has(callerId)) return res.status(403).json({ ok: false, error: "CALLER_NOT_IN_MATCH" });
    if (!participants.has(winnerId) || !participants.has(loserId)) {
      return res.status(403).json({ ok: false, error: "PLAYER_NOT_IN_MATCH" });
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
    saveDb();

    const winnerName = sanitizeName(winner.name || body.winnerName || "فائز");
    const loserName = sanitizeName(loser.name || body.loserName || "خصم");
    const finalText = sanitizeUtf8([`🏆 ${winnerName} فاز على ${loserName}!`, "", `💰 الجائزة: ${computedPrize} نقطة`, "", "يمكنك أنت أيضاً اللعب والفوز 🔥"].join("\n"));
    const replyMarkup = { inline_keyboard: [[buildGroupGameLaunchButton("🎮 العب الآن", "play")]] };
    if (BOT_TOKEN) {
      await replaceGroupChallengeMessage(ch, finalText, replyMarkup);
    }
    return res.json({ ok: true, status: "finished", prize: computedPrize, winnerId, loserId, winnerPoints: winner.points, loserPoints: loser.points });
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
    if (!db.users[key]) {
      db.users[key] = { id, name: incomingName, username: String(authUser.username || ""), points: STARTING_POINTS, welcomeBonusClaimed: true, botVerified: false, createdAt: Date.now() };
    } else {
      db.users[key].name = incomingName;
      if (authUser.username) db.users[key].username = String(authUser.username);
      // الحسابات القديمة التي أُنشئت عبر مسارات أخرى حصلت على نقاط البداية عند إنشائها؛
      // لا نعيد ضبط رصيدها عند كل مزامنة.
      if (!db.users[key].welcomeBonusClaimed) {
        db.users[key].welcomeBonusClaimed = true;
      }
    }
    saveDb();
    return res.json({ ok: true, user: { id, name: db.users[key].name, points: Number(db.users[key].points) || 0,  } });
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

setInterval(() => {
  try { ensureWeeklyCompetition(); } catch (e) { console.error("Weekly settlement error:", e.message); }
}, 60 * 1000);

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

app.listen(process.env.PORT || 3000, () => {
  console.log("Server running");
  ensureWebhookOnStartup().catch(() => {});
});
