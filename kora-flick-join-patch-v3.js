// Kora Flick - Challenge Join & Telegram Deep-Link Patch
// Drop this script inside index.html before </body>, or include it as a module/script.
(function () {
  const APP_URL = "https://lwsyfrlwsyfry717-dot.github.io/kora-flick-web/";
  const API_BASE = "https://kora-api-86hv.onrender.com";
  const API_URL = `${API_BASE}/api/challenge`;
  const BOT_USERNAME = "O_yi_op_bot";

  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg) {
    try {
      tg.ready();
      tg.expand();
      if (typeof tg.setHeaderColor === "function") tg.setHeaderColor("#0b0f19");
      if (typeof tg.setBackgroundColor === "function") tg.setBackgroundColor("#0b0f19");
    } catch (e) {}
  }

  function sanitizeCode(raw) {
    if (!raw) return null;
    let code = String(raw).trim().toUpperCase();
    if (code.startsWith("ROOM_")) code = code.slice(5);
    code = code.replace(/[^A-Z0-9_-]/g, "");
    return code || null;
  }

  function extractRoomCode() {
    const params = new URLSearchParams(window.location.search);
    let code = (
      params.get("room") ||
      params.get("challenge") ||
      params.get("tgWebAppStartParam") ||
      ""
    ).trim();

    if (!code && window.location.hash) {
      const hashMatch = window.location.hash.match(/(?:room|startapp|tgWebAppStartParam)=([^&]+)/i);
      if (hashMatch) code = decodeURIComponent(hashMatch[1]);
    }

    if (!code && tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) {
      code = String(tg.initDataUnsafe.start_param).trim();
    }

    return sanitizeCode(code);
  }

  function cleanUrlParams() {
    try {
      const url = new URL(window.location.href);
      ["room", "challenge", "tgWebAppStartParam"].forEach((k) => url.searchParams.delete(k));
      window.history.replaceState({}, document.title, url.toString());
    } catch (e) {}
  }

  const roomCode = extractRoomCode();
  if (!roomCode) return;

  window.pendingChallengeRoom = roomCode;
  try { localStorage.setItem("kora_pending_room", roomCode); } catch (e) {}

  window.buildKoraInviteUrl = function (code) {
    const clean = sanitizeCode(code) || "";
    return `${APP_URL}?room=${encodeURIComponent(clean)}`;
  };

  window.buildTelegramMiniAppInviteUrl = function (code) {
    const clean = sanitizeCode(code) || "";
    return `https://t.me/${BOT_USERNAME}?startapp=ROOM_${encodeURIComponent(clean)}`;
  };

  window.fetchChallengeInfo = async function (code) {
    const clean = sanitizeCode(code);
    if (!clean) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${API_BASE}/api/challenge/${encodeURIComponent(clean)}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" }
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    }
  };

  function showToast(message) {
    try {
      let banner = document.getElementById("kora-patch-banner");
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "kora-patch-banner";
        banner.style.cssText = [
          "position:fixed",
          "top:12px",
          "left:50%",
          "transform:translateX(-50%)",
          "z-index:99999",
          "background:#111827",
          "color:#f9fafb",
          "border:1px solid #374151",
          "padding:10px 14px",
          "border-radius:10px",
          "font-family:system-ui,-apple-system,sans-serif",
          "font-size:13px",
          "box-shadow:0 8px 24px rgba(0,0,0,0.4)",
          "max-width:92vw",
          "text-align:center"
        ].join(";");
        document.body.appendChild(banner);
      }
      banner.textContent = message;
      clearTimeout(banner._hideTimer);
      banner._hideTimer = setTimeout(() => {
        if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
      }, 4500);
    } catch (e) {}
  }

  function tryJoinRoom(code) {
    const candidates = [
      "joinRoom",
      "acceptChallenge",
      "joinChallenge",
      "openRoom",
      "enterRoom",
      "joinByCode"
    ];
    for (const name of candidates) {
      if (typeof window[name] === "function") {
        try {
          window[name](code);
          return true;
        } catch (e) {}
      }
    }
    return false;
  }

  function fallbackToChallengesList(code) {
    const btn = Array.from(document.querySelectorAll("button, a, div")).find(
      (el) => el.textContent && el.textContent.includes("التحديات المتاحة")
    );
    if (btn) btn.click();

    const inputs = Array.from(document.querySelectorAll("input"));
    const roomInput = inputs.find((inp) => /room|غرفة|كود|code/i.test(inp.placeholder || inp.name || ""));
    if (roomInput) {
      roomInput.value = code;
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      roomInput.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  async function run() {
    showToast(`جاري التحقق من الغرفة ${roomCode}...`);
    const info = await window.fetchChallengeInfo(roomCode);
    if (info && info.status) {
      window.pendingChallengeInfo = info;
    }

    let joined = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (tryJoinRoom(roomCode)) {
        joined = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    if (!joined) {
      fallbackToChallengesList(roomCode);
      showToast(`تم فتح التحديات — كود الغرفة: ${roomCode}`);
    }

    cleanUrlParams();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(run, 300));
  } else {
    setTimeout(run, 300);
  }

  window.KORA_CONFIG = { APP_URL, API_BASE, API_URL, BOT_USERNAME };
})();
