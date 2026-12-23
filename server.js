const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "64kb" }));

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID || "@Kora_7_9";
const BOT_USERNAME = process.env.BOT_USERNAME || "O_yi_op_bot";
const GROUP_URL = process.env.GROUP_URL || "https://t.me/Kora_7_9";
const ADMIN_CONTACT_URL = process.env.ADMIN_CONTACT_URL || `https://t.me/${BOT_USERNAME}`;
const ADMIN_USER_ID = process.env.ADMIN_USER_ID ? Number(process.env.ADMIN_USER_ID) : null;
const WEBAPP_URL = process.env.WEBAPP_URL || `https://t.me/${BOT_USERNAME}?startapp=play`;
const ALLOWED_STAKES = new Set([6, 12, 15, 20, 25, 40, 50, 100]);
const STARTING_POINTS = Number(process.env.STARTING_POINTS || 100);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_PRIZES = [300, 150, 50];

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
  weeklyHistory: []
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
        db.weeklyCompetition = raw.weeklyCompetition && typeof raw.weeklyCompetition === "object" ? raw.weeklyCompetition : null;
        db.weeklyHistory = Array.isArray(raw.weeklyHistory) ? raw.weeklyHistory : [];
        for (const [cCode, cData] of Object.entries(db.challenges)) {
          if (cData && typeof cData === "object") challenges.set(cCode, cData);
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

function ensureWeeklyCompetition() {
  const now = Date.now();
  if (!db.weeklyCompetition || !Number.isFinite(Number(db.weeklyCompetition.endAt))) {
    db.weeklyCompetition = { round: 1, startAt: now, endAt: now + WEEK_MS, players: {} };
    saveDb();
  }
  if (!db.weeklyCompetition.players || typeof db.weeklyCompetition.players !== "object") {
    db.weeklyCompetition.players = {};
  }
}

function settleWeeklyCompetition() {
  ensureWeeklyCompetition();
  let changed = false;
  let guard = 0;
  while (Date.now() >= Number(db.weeklyCompetition.endAt) && guard++ < 60) {
    const current = db.weeklyCompetition;
    const ranking = Object.entries(current.players || {})
      .map(([id, row]) => ({ id, points: Math.max(0, Number(row.points) || 0), wins: Math.max(0, Number(row.wins) || 0), name: sanitizeName(row.name || db.users[id]?.name || "لاعب") }))
      .filter(row => row.points > 0)
      .sort((a, b) => b.points - a.points || b.wins - a.wins || a.id.localeCompare(b.id));
    const awards = [];
    ranking.slice(0, 3).forEach((row, index) => {
      const prize = WEEKLY_PRIZES[index];
      const user = db.users[row.id];
      if (!user) return;
      user.points = Math.max(0, Number(user.points) || 0) + prize;
      awards.push({ userId: Number(row.id), name: row.name, rank: index + 1, score: row.points, prize });
    });
    const finishedAt = Number(current.endAt);
    db.weeklyHistory.unshift({ round: Number(current.round) || 1, startAt: Number(current.startAt) || finishedAt - WEEK_MS, endAt: finishedAt, awards });
    db.weeklyHistory = db.weeklyHistory.slice(0, 30);
    db.weeklyCompetition = {
      round: (Number(current.round) || 1) + 1,
      startAt: finishedAt,
      endAt: finishedAt + WEEK_MS,
      players: {}
    };
    changed = true;
    // Notify winners privately; wallet credits are already committed in db.json.
    if (BOT_TOKEN) {
      for (const award of awards) {
        telegramRequest("sendMessage", {
          chat_id: award.userId,
          text: `🏆 مبروك! انتهت الجولة الأسبوعية رقم ${Number(current.round) || 1}.\n${award.rank === 1 ? "🥇 المركز الأول" : award.rank === 2 ? "🥈 المركز الثاني" : "🥉 المركز الثالث"}\n💰 جائزتك: ${award.prize} نقطة\n🪙 رصيدك الجديد: ${db.users[String(award.userId)].points} نقطة\n\n⚽ بدأت جولة أسبوعية جديدة، حظاً موفقاً!`
        }).catch(() => null);
      }
    }
  }
  if (changed) saveDb();
  return changed;
}

function addWeeklyCompetitionPoints(userId, prize) {
  ensureWeeklyCompetition();
  settleWeeklyCompetition();
  const id = String(userId);
  const user = db.users[id];
  if (!user) return;
  const row = db.weeklyCompetition.players[id] || { userId: Number(userId), name: user.name || "لاعب", points: 0, wins: 0 };
  row.name = sanitizeName(user.name || row.name || "لاعب");
  row.points = Math.max(0, Number(row.points) || 0) + Math.max(0, Number(prize) || 0);
  row.wins = (Number(row.wins) || 0) + 1;
  db.weeklyCompetition.players[id] = row;
}

loadDb();
ensureWeeklyCompetition();
settleWeeklyCompetition();
setInterval(() => { try { settleWeeklyCompetition(); } catch (e) { console.error("Weekly settlement error:", e.message); } }, 15000);

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (req, res) => res.status(200).json({ ok: true, service: "kora-flick-api" }));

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
      if (data.status === "open" && data.creatorId && db.users[String(data.creatorId)]) {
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

function ensureUser(tgUser) {
  const id = Number(tgUser.id);
  const key = String(id);
  if (!db.users[key]) {
    db.users[key] = {
      id,
      name: sanitizeName(tgUser.first_name || tgUser.username || "لاعب"),
      username: tgUser.username || "",
      points: STARTING_POINTS,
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

async function isUserInGroup(userId) {
  if (!BOT_TOKEN) return false;
  try {
    const res = await telegramRequest("getChatMember", {
      chat_id: CHAT_ID,
      user_id: Number(userId)
    });
    if (!res || !res.ok || !res.result) return false;
    const status = res.result.status;
    return status === "creator" || status === "administrator" || status === "member" || status === "restricted";
  } catch (e) {
    return false;
  }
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
      [{ text: "🎮 دخول البوت واللعبة", url: WEBAPP_URL }],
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

function buildMainMenuText(user) {
  const name = sanitizeUtf8(user.name || "لاعب");
  const points = Math.max(0, Number(user.points) || 0);
  const referrals = Array.isArray(user.referrals) ? user.referrals.length : 0;
  return sanitizeUtf8([
    "╭━━━『 ⚽ كُـورَة فْـلِـيـك 』━━━╮",
    "       𓆩 أهـلاً بـك فـي عـالـم الـتـحـدي 𓆪",
    "╰━━━━━━━━━━━━━━━━━━━━╯",
    "",
    `♟ اللاعب  : ${name}`,
    `🆔 الآيدي : ${user.id}`,
    `💎 الرصيد : ${points} نقطة`,
    `👥 الدعوات : ${referrals} صديق`,
    "",
    "┏━━━━━━━━━━━━━━━━━━┓",
    "┃  اختر من القائمة وابدأ المنافسة  ┃",
    "┗━━━━━━━━━━━━━━━━━━┛",
    "🏆 العب • نافس • اجمع النقاط • تصدّر"
  ].join("\n"));
}

function buildMainMenuKeyboard(user) {
  return {
    inline_keyboard: [
      [{ text: "⚽  ابدأ اللعب الآن  🎮", url: WEBAPP_URL }],
      [{ text: "🎁  رابط الإحالة ومكافآتي", callback_data: "referral_show" }],
      [{ text: "💸  تحويل النقاط بالآيدي", callback_data: "transfer_start" }],
      [
        { text: "🔄 تحديث الرصيد", callback_data: "refresh_me" },
        { text: "💬 جروب اللعبة", url: GROUP_URL }
      ],
      [{ text: "📩  التواصل مع الإدارة", callback_data: "contact_start" }]
    ]
  };
}

function buildForceJoinKeyboard(startParam) {
  const botUrl = startParam
    ? `https://t.me/${BOT_USERNAME}?startapp=${encodeURIComponent(startParam)}`
    : WEBAPP_URL;
  return {
    inline_keyboard: [
      [{ text: "📢 الاشتراك في جروب اللعبة", url: GROUP_URL }],
      [{ text: "✅ تحققت من الاشتراك", callback_data: "check_sub" }],
      [{ text: "🎮 الدخول للعبة", url: botUrl }]
    ]
  };
}

async function sendForceJoinMessage(chatId, messageIdToEdit) {
  const text = sanitizeUtf8([
    "⚠️ الاشتراك الإجباري مطلوب!",
    "",
    "يجب الاشتراك أولاً في جروب اللعبة لاستخدام البوت أو الدخول في التحديات:",
    GROUP_URL
  ].join("\n"));

  const payload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: buildForceJoinKeyboard()
  };

  if (messageIdToEdit) {
    payload.message_id = messageIdToEdit;
    await telegramRequest("editMessageText", payload).catch(() => {});
  } else {
    await telegramRequest("sendMessage", payload).catch(() => {});
  }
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

      const joined = await isUserInGroup(from.id);
      if (!joined) {
        // Preserve a referral deep-link while the new player completes required group join.
        if (text.startsWith("/start ")) {
          const pendingPayload = text.split(" ").slice(1).join(" ").trim();
          if (pendingPayload.startsWith("ref_")) {
            const pendingUser = ensureUser(from);
            const pendingId = String(pendingPayload.slice(4)).replace(/[^0-9]/g, "").slice(0, 24);
            if (pendingId && Number(pendingId) !== Number(from.id) && !pendingUser.referredBy && !pendingUser.botStartedAt) {
              pendingUser.pendingReferralId = pendingId;
              saveDb();
            }
          }
        }
        await sendForceJoinMessage(chatId);
        return res.sendStatus(200);
      }

      const isFirstStart = !db.users[String(from.id)];
      const user = ensureUser(from);
      const session = userSessions.get(from.id);

      if (text === "/start" || text.startsWith("/start ")) {
        userSessions.delete(from.id);
        const startPayload = text.includes(" ") ? text.split(" ").slice(1).join(" ").trim() : "";
        // Track the first actual /start separately from account creation: the WebApp
        // may have created the player record before they ever opened the bot.
        const isFirstBotStart = !user.botStartedAt;
        if (isFirstBotStart) user.botStartedAt = Date.now();

        if (startPayload.startsWith("ref_") && isFirstBotStart) {
          const referrerId = String(startPayload.slice(4)).replace(/[^0-9]/g, "").slice(0, 24);
          const referrer = referrerId ? db.users[referrerId] : null;
          if (referrer && Number(referrerId) !== Number(from.id) && !user.referredBy) {
            referrer.referrals = Array.isArray(referrer.referrals) ? referrer.referrals : [];
            if (!referrer.referrals.includes(String(from.id))) {
              user.referredBy = referrerId;
              referrer.referrals.push(String(from.id));
              referrer.points = Math.max(0, Number(referrer.points) || 0) + 20;
              referrer.referralPoints = Math.max(0, Number(referrer.referralPoints) || 0) + 20;
              await telegramRequest("sendMessage", { chat_id: Number(referrerId), text: `🎉 مبروك! انضم لاعب جديد من رابط دعوتك.\n━━━━━━━━━━━━━━━━━━\n🎁 مكافأة الإحالة: +20 نقطة\n💎 رصيدك الحالي: ${referrer.points} نقطة\n👥 إجمالي الدعوات: ${referrer.referrals.length}` }).catch(() => {});
            }
            saveDb();
          }
        }
        saveDb();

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
          // Reserve the acceptor's stake exactly once before changing the challenge state.
          user.points = balance - stake;
          ch.status = "accepted";
          ch.acceptedBy = sanitizeName([from.first_name, from.last_name].filter(Boolean).join(" ") || user.name);
          ch.acceptedById = Number(from.id);
          ch.updatedAt = Date.now();
          const gameUrl = `https://t.me/${BOT_USERNAME}?startapp=join_${roomCode}_${stake}`;
          const groupText = sanitizeUtf8([`⚔️ تم قبول التحدي من ${ch.acceptedBy}!`, "", `👤 صاحب التحدي: ${ch.playerName}`, `💰 مبلغ الرهان: ${stake} نقطة`, `🏆 الجائزة: ${Math.floor(stake * 1.8)} نقطة`, "", "🔴 المباراة جاهزة الآن!"] .join("\n"));
          const groupMarkup = { inline_keyboard: [[{ text: "👁️ مشاهدة المباراة", url: gameUrl }]] };
          if (ch.messageId) {
            const edited = await telegramRequest("editMessageText", { chat_id: CHAT_ID, message_id: ch.messageId, text: groupText, disable_web_page_preview: true, reply_markup: groupMarkup }).catch(() => null);
            if (!edited || !edited.ok) {
              const sent = await telegramRequest("sendMessage", { chat_id: CHAT_ID, text: groupText, disable_web_page_preview: true, reply_markup: groupMarkup }).catch(() => null);
              if (sent && sent.ok && sent.result) ch.messageId = sent.result.message_id;
            }
          }
          saveDb();
          await telegramRequest("sendMessage", {
            chat_id: chatId,
            text: `✅ تم قبول التحدي بنجاح!\n💰 تم خصم ${stake} نقطة.\n🪙 رصيدك المتبقي: ${user.points} نقطة\n\nاستعد للمباراة ⚽`,
            reply_markup: { inline_keyboard: [[{ text: "🎮 الانتقال إلى اللعب الآن", url: gameUrl }]] }
          });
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
                  [{ text: "⚔️ الدخول للتحدي الآن", url: gameJoinUrl }],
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
                  [{ text: "⚔️ الدخول للتحدي الآن", url: gameJoinUrl }],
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
        const amount = Math.floor(Number(text));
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

      const joined = await isUserInGroup(from.id);
      if (!joined) {
        await sendForceJoinMessage(chatId, messageId);
        return res.sendStatus(200);
      }

      const user = ensureUser(from);

      if (data === "check_sub" || data === "refresh_me" || data === "cancel_session" || data === "cancel_transfer") {
        userSessions.delete(from.id);
        if (data === "check_sub" && user.pendingReferralId && !user.botStartedAt && !user.referredBy) {
          const referrerId = String(user.pendingReferralId);
          const referrer = db.users[referrerId];
          user.botStartedAt = Date.now();
          delete user.pendingReferralId;
          if (referrer && Number(referrerId) !== Number(from.id)) {
            referrer.referrals = Array.isArray(referrer.referrals) ? referrer.referrals : [];
            if (!referrer.referrals.includes(String(from.id))) {
              user.referredBy = referrerId;
              referrer.referrals.push(String(from.id));
              referrer.points = Math.max(0, Number(referrer.points) || 0) + 20;
              referrer.referralPoints = Math.max(0, Number(referrer.referralPoints) || 0) + 20;
              await telegramRequest("sendMessage", { chat_id: Number(referrerId), text: `🎉 مبروك! انضم لاعب جديد من رابط دعوتك.\n━━━━━━━━━━━━━━━━━━\n🎁 مكافأة الإحالة: +20 نقطة\n💎 رصيدك الحالي: ${referrer.points} نقطة\n👥 إجمالي الدعوات: ${referrer.referrals.length}` }).catch(() => {});
            }
          }
          saveDb();
        }
        await telegramRequest("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildMainMenuText(user),
          reply_markup: buildMainMenuKeyboard(user)
        }).catch(() => {});
        return res.sendStatus(200);
      }

      if (data === "referral_show") {
        const referralLink = `https://t.me/${BOT_USERNAME}?start=ref_${user.id}`;
        const referralCount = Array.isArray(user.referrals) ? user.referrals.length : 0;
        const referralPoints = Math.max(0, Number(user.referralPoints) || 0);
        const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(referralLink)}&text=${encodeURIComponent("⚽ انضم إلى كورة فليك والعب معي!")}`;
        const referralText = sanitizeUtf8([
          "╭━━━『 🎁 نِـظـام الإحـالـة 』━━━╮",
          "",
          "ادعُ أصدقاءك إلى كورة فليك،",
          "واحصل على 20 نقطة عن كل لاعب جديد",
          "يفتح البوت لأول مرة من رابطك.",
          "",
          `👥 الدعوات الناجحة: ${referralCount}`,
          `💎 مجموع نقاط الإحالة: ${referralPoints}`,
          "",
          "🔗 رابط دعوتك:",
          referralLink,
          "",
          "╰━━━━━━━━━━━━━━━━━━━━╯"
        ].join("\n"));
        await telegramRequest("sendMessage", {
          chat_id: chatId,
          text: referralText,
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [
            [{ text: "📤 مشاركة رابط الدعوة", url: shareUrl }],
            [{ text: "🏠 القائمة الرئيسية", callback_data: "refresh_me" }]
          ] }
        }).catch(() => {});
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
        db.users[String(userId)] = { id: userId, name: playerName, username: authUser.username || "", points: STARTING_POINTS, createdAt: Date.now() };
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
    db.users[String(userId)].points = Math.max(0, (Number(db.users[String(userId)].points) || 0) - stake);
    challenges.set(roomCode, {
      playerName: safePlayerName,
      creatorId: userId,
      stake,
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
    owner.points = Math.max(0, Number(owner.points) || 0) + Number(ch.stake || 0);
    ch.status = "cancelled_refunded";
    ch.updatedAt = Date.now();
    saveDb();
    if (ch.messageId) {
      awaitCancelMessage(ch.messageId).catch(() => {});
    }
    return res.json({ ok: true, refunded: Number(ch.stake) || 0, points: owner.points });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "CANCEL_ERROR" });
  }
});

async function awaitCancelMessage(messageId) {
  if (!BOT_TOKEN) return;
  return telegramRequest("editMessageText", {
    chat_id: CHAT_ID,
    message_id: messageId,
    text: "❌ انتهت مهلة التحدي أو ألغاه صاحبه. تمت إعادة الرهان إلى رصيد صاحبه.",
    reply_markup: { inline_keyboard: [[{ text: "🎮 العب الآن", url: WEBAPP_URL }]] }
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
      db.users[String(acceptorId)] = { id: acceptorId, name: acceptorName, username: "", points: STARTING_POINTS, createdAt: Date.now() };
    }
    if ((Number(db.users[String(acceptorId)].points) || 0) < Number(ch.stake)) {
      return res.status(409).json({ ok: false, error: "INSUFFICIENT_POINTS" });
    }
    db.users[String(acceptorId)].points = Math.max(0, (Number(db.users[String(acceptorId)].points) || 0) - Number(ch.stake));
    ch.status = "accepted";
    ch.acceptedBy = acceptorName;
    ch.acceptedById = acceptorId;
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
        [{ text: "👁️ مشاهدة المباراة", url: watchUrl }],
        [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
      ]
    };

    if (BOT_TOKEN) {
      let editedOk = false;
      if (ch.messageId) {
        const edited = await telegramRequest("editMessageText", {
          chat_id: CHAT_ID,
          message_id: ch.messageId,
          text: updatedText,
          disable_web_page_preview: true,
          reply_markup: acceptMarkup
        }).catch((err) => ({ ok: false, description: err?.message || "EDIT_FAILED" }));

        if (edited && edited.ok) {
          editedOk = true;
        } else {
          console.error("Accept edit failed:", edited);
        }
      }

      if (!editedOk) {
        const sent = await telegramRequest("sendMessage", {
          chat_id: CHAT_ID,
          text: updatedText,
          disable_web_page_preview: true,
          reply_markup: acceptMarkup
        }).catch((err) => ({ ok: false, description: err?.message || "SEND_FAILED" }));

        if (sent && sent.ok && sent.result && sent.result.message_id) {
          ch.messageId = sent.result.message_id;
        } else {
          console.error("Accept fallback send failed:", sent);
        }
      }
    }
    saveDb();

    return res.json({ ok: true, status: "accepted", acceptedBy: acceptorName, watchUrl });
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
    winner.points = Math.max(0, Number(winner.points) || 0) + computedPrize;
    loser.points = Math.max(0, Number(loser.points) || 0);
    winner.wins = (Number(winner.wins) || 0) + 1;
    loser.losses = (Number(loser.losses) || 0) + 1;
    winner.played = (Number(winner.played) || 0) + 1;
    loser.played = (Number(loser.played) || 0) + 1;
    addWeeklyCompetitionPoints(winnerId, computedPrize);
    saveDb();

    const winnerName = sanitizeName(winner.name || body.winnerName || "فائز");
    const loserName = sanitizeName(loser.name || body.loserName || "خصم");
    const finalText = sanitizeUtf8([`🏆 ${winnerName} فاز على ${loserName}!`, "", `💰 الجائزة: ${computedPrize} نقطة`, "", "يمكنك أنت أيضاً اللعب والفوز 🔥"].join("\n"));
    const replyMarkup = { inline_keyboard: [[{ text: "🎮 العب الآن", url: `https://t.me/${BOT_USERNAME}?startapp=play` }]] };
    let sentOk = false;
    if (BOT_TOKEN && ch.messageId) {
      const edited = await telegramRequest("editMessageText", { chat_id: CHAT_ID, message_id: ch.messageId, text: finalText, disable_web_page_preview: true, reply_markup: replyMarkup }).catch(() => null);
      sentOk = Boolean(edited && edited.ok);
    }
    if (BOT_TOKEN && !sentOk) {
      await telegramRequest("sendMessage", { chat_id: CHAT_ID, text: finalText, disable_web_page_preview: true, reply_markup: replyMarkup }).catch(() => null);
    }
    return res.json({ ok: true, status: "finished", prize: computedPrize, winnerPoints: winner.points, loserPoints: loser.points });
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
      db.users[key] = { id, name: incomingName, username: String(authUser.username || ""), points: STARTING_POINTS, createdAt: Date.now() };
    } else {
      db.users[key].name = incomingName;
      if (authUser.username) db.users[key].username = String(authUser.username);
    }
    saveDb();
    return res.json({ ok: true, user: { id, name: db.users[key].name, points: Number(db.users[key].points) || 0 } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "SYNC_ERROR" });
  }
});


app.get("/api/referrals/:userId", (req, res) => {
  const user = db.users[String(req.params.userId || "")];
  if (!user) return res.json({ ok: true, count: 0, points: 0 });
  return res.json({ ok: true, count: Array.isArray(user.referrals) ? user.referrals.length : 0, points: Number(user.referralPoints) || 0 });
});

app.get("/api/competition", (req, res) => {
  try {
    settleWeeklyCompetition();
    const competition = db.weeklyCompetition;
    const leaderboard = Object.entries(competition.players || {})
      .map(([id, row]) => ({
        userId: Number(id),
        name: sanitizeName(row.name || db.users[id]?.name || "لاعب"),
        points: Number(row.points) || 0,
        wins: Number(row.wins) || 0,
        losses: 0,
        played: Number(row.wins) || 0
      }))
      .sort((a, b) => b.points - a.points || b.wins - a.wins)
      .slice(0, 14);
    return res.json({
      ok: true,
      round: Number(competition.round) || 1,
      startAt: Number(competition.startAt),
      endAt: Number(competition.endAt),
      serverNow: Date.now(),
      prizes: WEEKLY_PRIZES,
      leaderboard,
      history: db.weeklyHistory.slice(0, 5)
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "COMPETITION_ERROR" });
  }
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

app.listen(process.env.PORT || 3000, () => console.log("Server running"));
