Kora Flick - reviewed build

Files:
- index.html: client game
- server.js: Express API

Checks completed:
- server.js JavaScript syntax: PASS (node --check)
- inline client JavaScript syntax: PASS (node --check)
- Review fixes: Telegram WebApp initData validation added to challenge creation, acceptance, and match settlement; settlement validates match participants and is idempotent; challenge stake is deducted from server balances at creation/acceptance; duplicate/invalid acceptance is rejected; malformed /api/user/:id route syntax fixed.

Important limitations:
- MQTT gameplay is still peer-to-peer. The server validates signed Telegram identities and settlement membership, but it does not independently simulate/verify the match score. A malicious participant could still falsify the reported winner.
- There is no automatic refund endpoint for abandoned/expired challenges. Add cancellation/refund and authoritative server gameplay before using valuable points.
- Set BOT_TOKEN, CHAT_ID, BOT_USERNAME, GROUP_URL, WEBAPP_URL, STARTING_POINTS, and PORT in the hosting environment. Telegram Web App must open with valid initData.
- Runtime/network tests against Telegram and MQTT were not performed here.
