# 升级联机版 · Sheng Ji Online

Real-time 4-player online Chinese Sheng Ji (升级 / Tractor) card game for phones — **Judy Builds Apps**.

- **Play live:** https://i2yc.github.io/shengji-online/
- **Backend API:** Cloudflare Worker + SQLite-backed Durable Objects (WebSocket Hibernation API), `worker/`
- **Single-player version:** https://i2yc.github.io/shengji-solo/

## Features
- 4-character room codes, shareable invite links, and inline QR codes
- Real-time dealing, declaring/overcalls (亮主/反主) with an always-on 亮主 button, kitty burial (扣底), trick play, scoring, and level progression (2 → A)
- Authoritative server (each player only receives their own hand; room state persisted in SQLite Durable Object storage)
- Fill empty seats with AI bots (Easy / Normal / Hard) so 1–3 friends can play together
- Optional throws (允许甩牌 / 不允许甩牌), deal speed, bilingual ZH/EN UI, sound effects
- Disconnect/reconnect via `localStorage` player token + host Bot Takeover
- 24-hour idle room cleanup via Durable Object Alarm

## Development & Tests
```bash
npm test
```
