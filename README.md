# Market War MVP

Market War is a multiplayer virtual stock market game. This deployable MVP keeps the server authoritative and implements registration, login, a shared market with 10 virtual stocks, 2-second ticks, market buy/sell orders, leaderboard updates, global chat, and a compact admin/event panel.

This build is intentionally scoped as a first deployment slice of the full specification. It uses a single Node.js service for API, WebSocket, static web UI, and worker tick loop, plus PostgreSQL and Redis containers.

## Local Run

```bash
cp .env.example .env
docker compose up -d --build
```

Open:

```text
http://localhost:3100
```

## Scripts

```bash
npm test
npm run lint
npm run build
```

## Default Ports

| Service | Port |
| --- | --- |
| Web/API/WS | 3100 on host, 4000 in container |
| PostgreSQL | internal only |
| Redis | internal only |

## Compliance Notice

This game uses only virtual assets and fictional stocks. All trading is simulated gameplay. It is not a securities trading service, does not involve real-money deposits or withdrawals, and does not provide investment advice.
