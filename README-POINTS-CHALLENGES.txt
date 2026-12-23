KORA FLICK – POINTS & GROUP CHALLENGE UPDATE

Files:
- index.html: Telegram Mini App frontend
- server.js: Express bot/API backend

Implemented in this update:
1) One server-side wallet is authoritative. The bot and Mini App read the same `db.json` user balance.
2) The Mini App sync endpoint now requires valid Telegram WebApp initData and ignores client-supplied point totals.
3) Restored the original stake tiers: 6, 12, 15, 20, 25, 40, 50, 100 points.
4) Restored the original prize ratio of 1.8x.
5) New group post format:
   ⚔️ [player] يريد اللعب ويطلب خصمًا قويًا!
   💰 مبلغ الرهان: [stake] نقطة
   🏆 الجائزة: [prize] نقطة
   تحدٍ 1vs1 بلعبة كرة الفليك ⚽
6) Group accept button opens the bot with an accept token. The bot checks the acceptor's server balance, rejects insufficient balance, deducts the stake once, edits the group message, and sends a game-launch button.
7) The host waits in the exact private room until the bot-accepted player joins. Automatic lobby pairing was removed from this group-challenge path.
8) Group message is edited after acceptance and again after match settlement. Final post has an “العب الآن” button.
9) Open challenge cancellation / 60-second timeout refunds the host's reserved stake. Expired open challenges are also refunded.
10) Restored and redesigned the in-game weekly competition panel with a countdown, round number, top-three prize podium (300/150/50), and top-14 leaderboard. The separate group competition / old group leaderboard post is disabled; the bot attempts to delete its previously saved board message on startup. One-to-one challenge messages remain active.
11) Added referral rewards: the inviter receives 20 points when a genuinely new user starts the bot using their ref_ link; repeat/self referrals are blocked. Referral totals are shown in the game.

Required environment variables:
- BOT_TOKEN
- CHAT_ID (e.g. @Kora_7_9)
- BOT_USERNAME (without @)
- GROUP_URL
- WEBAPP_URL (optional)
- PORT (optional)

Important limitations / deployment checks:
- The server still uses the existing JSON file database. Use persistent storage and a single server instance; concurrent multi-instance writes are not safe.
- Match result is still reported by a participant's client. Participant identity and one-time settlement are checked, but this is NOT server-authoritative anti-cheat. Do not treat points as cash or high-value currency until match simulation/score validation moves to the backend.
- The MQTT connection and full two-phone Telegram flow have not been run against live credentials here.
- Back up db.json before deploying. Do not replace the production database with an empty one.

Install/run:
  npm install
  npm start

Configure the environment variables above in the hosting provider before starting the server.


تحديث المسابقة الأسبوعية V5:
- المسابقة الأسبوعية أصبحت من جهة السيرفر ومدتها 7 أيام وفق توقيت السيرفر.
- نقاط ترتيب الأسبوع تحتسب من جوائز الفوز في مباريات 1 ضد 1، ولا تعتمد على الرصيد الكلي.
- عند نهاية الأسبوع تُضاف جوائز 300/150/50 إلى أرصدة المراكز الثلاثة تلقائياً، ثم تبدأ جولة جديدة وتُصفّر نقاط الجولة فقط.
- راجع README-WEEKLY-COMPETITION.txt للتفاصيل. لا تحذف db.json عند النشر.
