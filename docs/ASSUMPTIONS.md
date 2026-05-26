# Assumptions

- The first remote deployment uses one Node.js app for API, static frontend, Socket.IO, and the market tick worker. This keeps the MVP deployable on a clean server before splitting into `apps/web`, `apps/server`, and `apps/worker`.
- PostgreSQL persists users, accounts, positions, orders, executions, and chat messages. Market price state is held in the authoritative app process and broadcast every tick.
- Redis is provisioned by Docker Compose for compatibility with the target architecture, but this first deployment does not require Redis Streams yet.
- Orders are queued and settled on the next 2-second tick. Only market buy and market sell are supported.
- Admin actions are exposed in the UI for publishing news and opening/pausing/closing the market. A full role-based admin page can be split out later.
- Host port `3000` was already occupied on the target server, so the app is deployed on host port `3100`.
