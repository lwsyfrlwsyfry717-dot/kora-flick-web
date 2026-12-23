const express = require("express");
const fs = require("fs");
const path = require("path");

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

const DB_PATH = path.join(__dirname, "db.json");

const recentChallenges = new Map();
const DEDUP_WINDOW_MS = 25 * 1000;

const challenges = new Map();
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

const userSessions = new Map();

let db = {
  users: {},
  groupBoard: { chatId: null, messageId: null },
  challenges: {}
};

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

loadDb();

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
  return sanitizeUtf8([
    "╔═══════════════════════════╗",
    "⚽   كـورة فـلـيـك • حـسـابـك   ⚽",
    "╚═══════════════════════════╝",
    `👤 اللاعب: ${sanitizeUtf8(user.name || "لاعب")}`,
    `🆔 الآيدي: ${user.id}`,
    `💎 الرصيد: ${user.points} نقطة`,
    "┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄",
    "✨ اختر وجهتك من القائمة أدناه:"
  ].join("\n"));
}

function buildMainMenuKeyboard(user) {
  return {
    inline_keyboard: [
      [{ text: "🎮 الدخول في اللعبة", url: WEBAPP_URL }],
      [{ text: "💸 تحويل النقاط بالآيدي", callback_data: "transfer_start" }],
      [{ text: "📩 التواصل معي", callback_data: "contact_start" }],
      [
        { text: "🔄 تحديث الرصيد", callback_data: "refresh_me" },
        { text: "💬 جروب اللعبة", url: GROUP_URL }
      ]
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

      if (isGroup) {
        if (text === "/board" || text.startsWith("/board@")) {
          await syncGroupBoard(chatId);
        }
        return res.sendStatus(200);
      }

      const joined = await isUserInGroup(from.id);
      if (!joined) {
        await sendForceJoinMessage(chatId);
        return res.sendStatus(200);
      }

      const user = ensureUser(from);
      const session = userSessions.get(from.id);

      if (text === "/start" || text.startsWith("/start ")) {
        userSessions.delete(from.id);
        const startPayload = text.includes(" ") ? text.split(" ").slice(1).join(" ").trim() : "";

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
        await syncGroupBoard(CHAT_ID);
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
        await syncGroupBoard(CHAT_ID);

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
        await telegramRequest("editMessageText", {
          chat_id: chatId,
          message_id: messageId,
          text: buildMainMenuText(user),
          reply_markup: buildMainMenuKeyboard(user)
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
    const playerName = sanitizeName(body.playerName);
    const hideRoomCode = body.hideRoomCode !== false;
    const userId = body.userId ? Number(body.userId) : null;

    if (!roomCode || !Number.isFinite(stake) || stake <= 0) {
      return res.status(400).json({ ok: false, error: "BAD_DATA" });
    }
    if (!ALLOWED_STAKES.has(stake)) {
      return res.status(400).json({ ok: false, error: "INVALID_STAKE" });
    }

    if (userId) {
      const joined = await isUserInGroup(userId);
      if (!joined) {
        return res.status(403).json({ ok: false, error: "SUBSCRIPTION_REQUIRED", groupUrl: GROUP_URL });
      }
      if (!db.users[String(userId)]) {
        db.users[String(userId)] = {
          id: userId,
          name: playerName,
          username: "",
          points: STARTING_POINTS,
          createdAt: Date.now()
        };
        saveDb();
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
    const startappUrl = `https://t.me/${BOT_USERNAME}?start=join_${roomCode}_${stake}`;

    const safePlayerName = sanitizeUtf8(playerName || "لاعب");
    const text = sanitizeUtf8([
      "⚡ تحد جديد في كورة فليك",
      `👤 اللاعب: ${safePlayerName}`,
      `🪙 الرهان: ${stake} نقطة`,
      `🏆 الجائزة: ${prize} نقطة`,
      `🎮 الغرفة: ${roomDisplay}`
    ].join("\n"));

    const j = await telegramRequest("sendMessage", {
      chat_id: CHAT_ID,
      text,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [{ text: "⚡ قبول التحدي", url: startappUrl }],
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
      stake,
      messageId,
      status: "open",
      acceptedBy: null,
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

app.post("/api/challenge/accept", async (req, res) => {
  try {
    cleanupChallenges();
    const body = req.body || {};
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const acceptorName = sanitizeName(body.acceptorName || body.playerName || "خصم");

    if (!roomCode) return res.status(400).json({ ok: false, error: "BAD_ROOM" });

    const ch = challenges.get(roomCode);
    if (!ch) return res.status(404).json({ ok: false, error: "NOT_FOUND" });
    if (ch.status === "accepted") {
      return res.status(409).json({ ok: false, error: "ALREADY_ACCEPTED", acceptedBy: ch.acceptedBy });
    }

    ch.status = "accepted";
    ch.acceptedBy = acceptorName;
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
    if (!BOT_TOKEN) return res.status(500).json({ ok: false, error: "NO_TOKEN" });

    cleanupChallenges();
    const body = req.body || {};
    const roomCode = String(body.roomCode || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const winnerName = sanitizeName(body.winnerName || "فائز");
    const loserName = sanitizeName(body.loserName || "خصم");
    const winnerId = body.winnerId ? Number(body.winnerId) : null;
    const loserId = body.loserId ? Number(body.loserId) : null;
    const prize = Number(body.prize);
    const stake = Number(body.stake);

    const computedPrize =
      Number.isFinite(prize) && prize > 0
        ? Math.floor(prize)
        : Number.isFinite(stake) && stake > 0
          ? Math.floor(stake * 1.8)
          : 0;

    if (computedPrize <= 0) {
      return res.status(400).json({ ok: false, error: "BAD_PRIZE" });
    }

    const ch = roomCode ? challenges.get(roomCode) : null;
    if (ch && ch.status === "finished") {
      return res.status(200).json({ ok: true, status: "finished", deduplicated: true, prize: computedPrize });
    }

    if (winnerId && db.users[String(winnerId)]) {
      db.users[String(winnerId)].points += computedPrize;
    }
    if (loserId && db.users[String(loserId)] && Number.isFinite(stake) && stake > 0) {
      db.users[String(loserId)].points = Math.max(0, db.users[String(loserId)].points - Math.floor(stake));
    }

    if (ch) {
      ch.status = "finished";
      ch.updatedAt = Date.now();
    }
    saveDb();

    const playAgainUrl = `https://t.me/${BOT_USERNAME}?startapp=play_again`;
    const safeWinnerName = sanitizeUtf8(winnerName || "لاعب");
    const safeLoserName = sanitizeUtf8(loserName || "لاعب");
    const finalText = sanitizeUtf8([
      `🏆 ${safeWinnerName} فاز على ${safeLoserName}!`,
      "",
      `🪙 الجائزة: ${computedPrize} نقطة`,
      "",
      "🔥 يمكنك أنت أيضاً اللعب والفوز"
    ].join("\n"));

    const replyMarkup = {
      inline_keyboard: [
        [{ text: "🔁 اللعب مجدداً", url: playAgainUrl }],
        [{ text: "💬 جروب اللعبة", url: GROUP_URL }]
      ]
    };

    let finishEditedOk = false;
    if (ch && ch.messageId) {
      const edited = await telegramRequest("editMessageText", {
        chat_id: CHAT_ID,
        message_id: ch.messageId,
        text: finalText,
        disable_web_page_preview: true,
        reply_markup: replyMarkup
      }).catch((err) => ({ ok: false, description: err?.message || "EDIT_FAILED" }));

      if (edited && edited.ok) {
        finishEditedOk = true;
      } else {
        console.error("Finish edit failed:", edited);
      }
    }

    if (!finishEditedOk) {
      const sent = await telegramRequest("sendMessage", {
        chat_id: CHAT_ID,
        text: finalText,
        disable_web_page_preview: true,
        reply_markup: replyMarkup
      }).catch((err) => ({ ok: false, description: err?.message || "SEND_FAILED" }));

      if (sent && sent.ok && sent.result && sent.result.message_id && ch) {
        ch.messageId = sent.result.message_id;
      } else if (!sent || !sent.ok) {
        console.error("Finish send failed:", sent);
      }
    }

    await syncGroupBoard(CHAT_ID);

    return res.json({ ok: true, status: "finished", prize: computedPrize });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "FINISH_ERROR" });
  }
});

app.post("/api/user/sync", (req, res) => {
  try {
    const body = req.body || {};
    const id = Number(body.id || body.userId);
    if (!id) return res.status(400).json({ ok: false, error: "BAD_ID" });

    const key = String(id);
    const hasPoints = body.points !== undefined && body.points !== null && Number.isFinite(Number(body.points));
    const incomingPoints = hasPoints ? Math.max(0, Math.floor(Number(body.points))) : null;
    const incomingName = body.name ? sanitizeName(body.name) : null;

    if (!db.users[key]) {
      db.users[key] = {
        id,
        name: incomingName || "لاعب",
        username: String(body.username || ""),
        points: incomingPoints !== null ? incomingPoints : STARTING_POINTS,
        createdAt: Date.now()
      };
    } else {
      if (incomingName) db.users[key].name = incomingName;
      if (body.username) db.users[key].username = String(body.username);
      // Only allow updating points when explicitly forced (or when creating a new user)
      if (incomingPoints !== null && body.forcePoints === true) {
        db.users[key].points = incomingPoints;
      }
    }

    saveDb();
    syncGroupBoard(CHAT_ID).catch(() => {});

    return res.json({
      ok: true,
      user: {
        id: db.users[key].id,
        name: db.users[key].name,
        points: db.users[key].points
      }
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "SYNC_ERROR" });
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

app.get("/api/user/:id",, async (req, res) => {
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
