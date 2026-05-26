require("dotenv").config();

const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || "change-me-in-production";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";
const PASSWORD_HASH_ROUNDS = Number(process.env.PASSWORD_HASH_ROUNDS || 12);
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/market_war";
const TICK_INTERVAL_MS = Number(process.env.TICK_INTERVAL_MS || 2000);
const DEFAULT_INITIAL_CASH = Number(process.env.DEFAULT_INITIAL_CASH || 100000);
const FEE_RATE = Number(process.env.FEE_RATE || 0.0005);
const MAX_SLIPPAGE_RATE = Number(process.env.MAX_SLIPPAGE_RATE || 0.015);

const MARKET_ID = "main-market";
const MARKET_NAME = "Market War: Main Arena";

const pool = new Pool({ connectionString: DATABASE_URL });

const stockTemplates = [
  ["AUR", "Aurora Robotics", "AI", 83, 950000, 0.004],
  ["NOVA", "Nova Energy", "Energy", 47, 700000, 0.006],
  ["TIDE", "Tide Logistics", "Transport", 32, 480000, 0.007],
  ["BYTE", "Byte Harbor", "Cloud", 128, 1200000, 0.004],
  ["MINT", "MintPay", "Fintech", 61, 620000, 0.008],
  ["ORBT", "Orbit Foods", "Consumer", 24, 360000, 0.01],
  ["QNTM", "Quantum Forge", "Deep Tech", 155, 1500000, 0.005],
  ["VOLT", "Volt Grid", "Utility", 39, 580000, 0.006],
  ["LUMA", "Luma Media", "Media", 18, 300000, 0.011],
  ["HELI", "Helio Medical", "Health", 72, 760000, 0.006]
];

const market = {
  id: MARKET_ID,
  name: MARKET_NAME,
  status: "OPEN",
  currentTick: 0,
  openedAt: new Date().toISOString(),
  news: [
    {
      id: crypto.randomUUID(),
      title: "Market opened",
      description: "The virtual exchange is live. All assets are simulated.",
      createdAt: new Date().toISOString()
    }
  ]
};

const stocks = stockTemplates.map(([symbol, name, sector, price, liquidity, volatility]) => ({
  id: symbol,
  symbol,
  name,
  sector,
  currentPrice: price,
  previousPrice: price,
  openingPrice: price,
  liquidity,
  volatility,
  maxMovePerTick: 0.08,
  status: "ACTIVE",
  heat: 0,
  ticks: [{ tick: 0, price }]
}));

const queuedOrders = [];
let io;

function roundMoney(value) {
  return Math.round(Number(value) * 10000) / 10000;
}

function calculateSlippage(notional, liquidity, maxSlippageRate = MAX_SLIPPAGE_RATE) {
  if (!Number.isFinite(notional) || !Number.isFinite(liquidity) || liquidity <= 0) return 0;
  return Math.min(maxSlippageRate, Math.max(0, notional / liquidity) * 0.025);
}

function calculateNextPrice({ price, buyNotional, sellNotional, liquidity, volatility, maxMovePerTick }) {
  const netFlow = buyNotional - sellNotional;
  const flowImpact = liquidity > 0 ? netFlow / liquidity : 0;
  const randomNoise = (Math.random() - 0.5) * volatility;
  const rawMove = flowImpact * 0.35 + randomNoise;
  const limitedMove = Math.max(-maxMovePerTick, Math.min(maxMovePerTick, rawMove));
  return roundMoney(Math.max(0.01, price * (1 + limitedMove)));
}

function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email, nickname: user.nickname, role: user.role }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN
  });
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "UNAUTHORIZED" });
  req.user = payload;
  return next();
}

async function waitForDatabase(retries = 40) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await pool.query("select 1");
      return;
    } catch (error) {
      if (attempt === retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

async function initDatabase() {
  await pool.query(`
    create table if not exists users (
      id text primary key,
      email text unique not null,
      password_hash text not null,
      nickname text unique not null,
      role text not null default 'USER',
      created_at timestamptz not null default now()
    );

    create table if not exists accounts (
      user_id text primary key references users(id) on delete cascade,
      cash numeric(18,4) not null default 100000,
      equity numeric(18,4) not null default 100000,
      realized_pnl numeric(18,4) not null default 0,
      max_drawdown numeric(10,6) not null default 0,
      peak_equity numeric(18,4) not null default 100000,
      score numeric(18,4) not null default 0,
      updated_at timestamptz not null default now()
    );

    create table if not exists positions (
      user_id text not null references users(id) on delete cascade,
      symbol text not null,
      quantity numeric(18,6) not null default 0,
      avg_cost numeric(18,4) not null default 0,
      primary key (user_id, symbol)
    );

    create table if not exists orders (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      symbol text not null,
      side text not null,
      quantity numeric(18,6) not null,
      status text not null,
      requested_tick int not null,
      filled_tick int,
      filled_price numeric(18,4),
      reject_reason text,
      idempotency_key text not null,
      created_at timestamptz not null default now(),
      unique(user_id, idempotency_key)
    );

    create table if not exists executions (
      id text primary key,
      order_id text not null references orders(id) on delete cascade,
      user_id text not null references users(id) on delete cascade,
      symbol text not null,
      side text not null,
      quantity numeric(18,6) not null,
      price numeric(18,4) not null,
      notional numeric(18,4) not null,
      fee numeric(18,4) not null,
      tick_number int not null,
      created_at timestamptz not null default now()
    );

    create table if not exists chat_messages (
      id text primary key,
      user_id text references users(id) on delete set null,
      nickname text not null,
      message text not null,
      created_at timestamptz not null default now()
    );
  `);

  const adminEmail = process.env.ADMIN_EMAIL || "admin@example.com";
  const adminPassword = process.env.ADMIN_PASSWORD || "admin123456";
  const existing = await pool.query("select id from users where email = $1", [adminEmail]);
  if (existing.rowCount === 0) {
    const id = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(adminPassword, PASSWORD_HASH_ROUNDS);
    await pool.query(
      "insert into users (id, email, password_hash, nickname, role) values ($1, $2, $3, $4, 'ADMIN')",
      [id, adminEmail, passwordHash, "admin"]
    );
    await ensureAccount(id);
  }
}

async function ensureAccount(userId) {
  await pool.query(
    `insert into accounts (user_id, cash, equity, peak_equity)
     values ($1, $2, $2, $2)
     on conflict (user_id) do nothing`,
    [userId, DEFAULT_INITIAL_CASH]
  );
}

async function getAccount(userId) {
  await ensureAccount(userId);
  const accountResult = await pool.query("select * from accounts where user_id = $1", [userId]);
  const positionsResult = await pool.query("select * from positions where user_id = $1 and quantity > 0 order by symbol", [
    userId
  ]);
  return {
    cash: Number(accountResult.rows[0].cash),
    equity: Number(accountResult.rows[0].equity),
    realizedPnl: Number(accountResult.rows[0].realized_pnl),
    maxDrawdown: Number(accountResult.rows[0].max_drawdown),
    score: Number(accountResult.rows[0].score),
    positions: positionsResult.rows.map((row) => ({
      symbol: row.symbol,
      quantity: Number(row.quantity),
      avgCost: Number(row.avg_cost),
      marketValue: roundMoney(Number(row.quantity) * getStock(row.symbol).currentPrice)
    }))
  };
}

function getStock(symbol) {
  return stocks.find((stock) => stock.symbol === symbol);
}

async function recalculateAccount(client, userId) {
  const account = await client.query("select cash, peak_equity from accounts where user_id = $1", [userId]);
  const positions = await client.query("select symbol, quantity from positions where user_id = $1", [userId]);
  const cash = Number(account.rows[0].cash);
  const holdingsValue = positions.rows.reduce((sum, row) => {
    const stock = getStock(row.symbol);
    return sum + Number(row.quantity) * (stock ? stock.currentPrice : 0);
  }, 0);
  const equity = roundMoney(cash + holdingsValue);
  const peak = Math.max(Number(account.rows[0].peak_equity || DEFAULT_INITIAL_CASH), equity);
  const drawdown = peak > 0 ? Math.max(0, (peak - equity) / peak) : 0;
  const returnPct = (equity - DEFAULT_INITIAL_CASH) / DEFAULT_INITIAL_CASH;
  const score = roundMoney(returnPct * 10000 - drawdown * 3000);
  await client.query(
    `update accounts
     set equity = $2, peak_equity = $3, max_drawdown = $4, score = $5, updated_at = now()
     where user_id = $1`,
    [userId, equity, peak, drawdown, score]
  );
}

async function getLeaderboard(limit = 50) {
  const result = await pool.query(
    `select u.id, u.nickname, a.equity, a.score, a.max_drawdown
     from accounts a
     join users u on u.id = a.user_id
     order by a.score desc, a.equity desc
     limit $1`,
    [limit]
  );
  return result.rows.map((row, index) => ({
    rank: index + 1,
    userId: row.id,
    nickname: row.nickname,
    equity: Number(row.equity),
    score: Number(row.score),
    maxDrawdown: Number(row.max_drawdown)
  }));
}

function publicMarketState() {
  const index = roundMoney(stocks.reduce((sum, stock) => sum + stock.currentPrice / stock.openingPrice, 0) * 1000);
  return {
    market: { ...market, index },
    stocks: stocks.map((stock) => ({
      ...stock,
      changePct: roundMoney((stock.currentPrice - stock.openingPrice) / stock.openingPrice),
      ticks: stock.ticks.slice(-80)
    }))
  };
}

async function queueOrder(user, body) {
  if (market.status !== "OPEN") return { status: 400, body: { error: "MARKET_NOT_OPEN" } };
  const symbol = String(body.symbol || "").toUpperCase();
  const side = String(body.side || "").toUpperCase();
  const quantity = Number(body.quantity);
  const idempotencyKey = String(body.idempotencyKey || crypto.randomUUID());
  const stock = getStock(symbol);
  if (!stock || stock.status !== "ACTIVE") return { status: 404, body: { error: "STOCK_NOT_FOUND" } };
  if (!["BUY", "SELL"].includes(side) || !Number.isFinite(quantity) || quantity <= 0) {
    return { status: 400, body: { error: "INVALID_QUANTITY" } };
  }
  if (queuedOrders.filter((order) => order.userId === user.sub && order.requestedTick === market.currentTick).length >= 3) {
    return { status: 429, body: { error: "ORDER_RATE_LIMITED" } };
  }
  const orderId = crypto.randomUUID();
  try {
    await pool.query(
      `insert into orders (id, user_id, symbol, side, quantity, status, requested_tick, idempotency_key)
       values ($1, $2, $3, $4, $5, 'QUEUED', $6, $7)`,
      [orderId, user.sub, symbol, side, quantity, market.currentTick, idempotencyKey]
    );
  } catch (error) {
    return { status: 409, body: { error: "DUPLICATE_ORDER" } };
  }
  const order = { id: orderId, status: "QUEUED", symbol, side, quantity };
  queuedOrders.push({ id: orderId, userId: user.sub, symbol, side, quantity, requestedTick: market.currentTick });
  return { status: 200, body: { order } };
}

async function createApp() {
  await waitForDatabase();
  await initDatabase();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "1mb" }));
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", tick: market.currentTick, marketStatus: market.status });
  });

  app.post("/api/auth/register", async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase();
    const nickname = String(req.body.nickname || "").trim().slice(0, 24);
    const password = String(req.body.password || "");
    if (!email.includes("@") || nickname.length < 2 || password.length < 8) {
      return res.status(400).json({ error: "INVALID_INPUT" });
    }
    const id = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(password, PASSWORD_HASH_ROUNDS);
    try {
      await pool.query("insert into users (id, email, password_hash, nickname) values ($1, $2, $3, $4)", [
        id,
        email,
        passwordHash,
        nickname
      ]);
      await ensureAccount(id);
      const user = { id, email, nickname, role: "USER" };
      return res.json({ token: signToken(user), user });
    } catch (error) {
      return res.status(409).json({ error: "USER_EXISTS" });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const result = await pool.query("select * from users where email = $1", [email]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }
    await ensureAccount(user.id);
    return res.json({
      token: signToken(user),
      user: { id: user.id, email: user.email, nickname: user.nickname, role: user.role }
    });
  });

  app.get("/api/auth/me", authMiddleware, async (req, res) => {
    const result = await pool.query("select id, email, nickname, role from users where id = $1", [req.user.sub]);
    if (!result.rows[0]) return res.status(401).json({ error: "UNAUTHORIZED" });
    res.json({ user: result.rows[0], account: await getAccount(req.user.sub) });
  });

  app.get("/api/market", authMiddleware, async (req, res) => {
    res.json({ ...publicMarketState(), account: await getAccount(req.user.sub), leaderboard: await getLeaderboard(10) });
  });

  app.post("/api/orders", authMiddleware, async (req, res) => {
    const result = await queueOrder(req.user, req.body);
    res.status(result.status).json(result.body);
  });

  app.post("/api/admin/news", authMiddleware, async (req, res) => {
    if (req.user.role !== "ADMIN") return res.status(403).json({ error: "FORBIDDEN" });
    const item = {
      id: crypto.randomUUID(),
      title: String(req.body.title || "Breaking market news").slice(0, 80),
      description: String(req.body.description || "").slice(0, 240),
      createdAt: new Date().toISOString()
    };
    market.news.unshift(item);
    market.news = market.news.slice(0, 12);
    io.emit("news.flash", item);
    res.json({ news: item });
  });

  app.post("/api/admin/market-status", authMiddleware, (req, res) => {
    if (req.user.role !== "ADMIN") return res.status(403).json({ error: "FORBIDDEN" });
    const status = String(req.body.status || "").toUpperCase();
    if (!["OPEN", "PAUSED", "CLOSED"].includes(status)) return res.status(400).json({ error: "INVALID_STATUS" });
    market.status = status;
    io.emit("market.status", { status });
    res.json({ market });
  });

  const httpServer = http.createServer(app);
  io = new Server(httpServer, { cors: { origin: "*" } });

  io.use((socket, next) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    const payload = verifyToken(token);
    if (!payload) return next(new Error("UNAUTHORIZED"));
    socket.user = payload;
    socket.join(`user:${payload.sub}`);
    return next();
  });

  io.on("connection", (socket) => {
    socket.on("market.join", async () => {
      socket.join(`market:${MARKET_ID}`);
      socket.emit("market.snapshot", {
        ...publicMarketState(),
        account: await getAccount(socket.user.sub),
        leaderboard: await getLeaderboard(10)
      });
    });

    socket.on("chat.send", async (payload) => {
      const message = String((payload && payload.message) || "").trim().slice(0, 200);
      if (!message) return;
      const item = {
        id: crypto.randomUUID(),
        userId: socket.user.sub,
        nickname: socket.user.nickname,
        message,
        createdAt: new Date().toISOString()
      };
      await pool.query("insert into chat_messages (id, user_id, nickname, message) values ($1, $2, $3, $4)", [
        item.id,
        item.userId,
        item.nickname,
        item.message
      ]);
      io.to(`market:${MARKET_ID}`).emit("chat.message", item);
    });

    socket.on("order.place", async (payload, ack) => {
      const result = await queueOrder(socket.user, payload || {});
      if (typeof ack === "function") ack(result);
      if (result.status >= 400) socket.emit("order.rejected", result.body);
    });
  });

  return httpServer;
}

async function processOrder(order) {
  const stock = getStock(order.symbol);
  if (!stock) return { status: "REJECTED", reason: "STOCK_NOT_FOUND" };
  const client = await pool.connect();
  try {
    await client.query("begin");
    const accountResult = await client.query("select * from accounts where user_id = $1 for update", [order.userId]);
    if (!accountResult.rows[0]) throw new Error("ACCOUNT_NOT_FOUND");
    const priceBase = stock.currentPrice;
    const notionalBase = order.quantity * priceBase;
    const slippage = calculateSlippage(notionalBase, stock.liquidity);
    const executionPrice = roundMoney(priceBase * (order.side === "BUY" ? 1 + slippage : 1 - slippage));
    const notional = roundMoney(order.quantity * executionPrice);
    const fee = roundMoney(notional * FEE_RATE);

    if (order.side === "BUY") {
      const cash = Number(accountResult.rows[0].cash);
      if (cash < notional + fee) {
        await client.query("update orders set status = 'REJECTED', reject_reason = 'INSUFFICIENT_CASH' where id = $1", [
          order.id
        ]);
        await client.query("commit");
        return { status: "REJECTED", reason: "INSUFFICIENT_CASH" };
      }
      const pos = await client.query("select * from positions where user_id = $1 and symbol = $2 for update", [
        order.userId,
        order.symbol
      ]);
      const currentQty = Number(pos.rows[0]?.quantity || 0);
      const currentAvg = Number(pos.rows[0]?.avg_cost || 0);
      const newQty = currentQty + order.quantity;
      const newAvg = roundMoney((currentQty * currentAvg + notional) / newQty);
      await client.query("update accounts set cash = cash - $2 where user_id = $1", [order.userId, notional + fee]);
      await client.query(
        `insert into positions (user_id, symbol, quantity, avg_cost) values ($1, $2, $3, $4)
         on conflict (user_id, symbol) do update set quantity = $3, avg_cost = $4`,
        [order.userId, order.symbol, newQty, newAvg]
      );
    } else {
      const pos = await client.query("select * from positions where user_id = $1 and symbol = $2 for update", [
        order.userId,
        order.symbol
      ]);
      const currentQty = Number(pos.rows[0]?.quantity || 0);
      if (currentQty < order.quantity) {
        await client.query("update orders set status = 'REJECTED', reject_reason = 'INSUFFICIENT_POSITION' where id = $1", [
          order.id
        ]);
        await client.query("commit");
        return { status: "REJECTED", reason: "INSUFFICIENT_POSITION" };
      }
      await client.query("update accounts set cash = cash + $2 where user_id = $1", [order.userId, notional - fee]);
      await client.query("update positions set quantity = quantity - $3 where user_id = $1 and symbol = $2", [
        order.userId,
        order.symbol,
        order.quantity
      ]);
    }

    await client.query(
      "update orders set status = 'FILLED', filled_tick = $2, filled_price = $3 where id = $1",
      [order.id, market.currentTick, executionPrice]
    );
    await client.query(
      `insert into executions (id, order_id, user_id, symbol, side, quantity, price, notional, fee, tick_number)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [crypto.randomUUID(), order.id, order.userId, order.symbol, order.side, order.quantity, executionPrice, notional, fee, market.currentTick]
    );
    await recalculateAccount(client, order.userId);
    await client.query("commit");
    return { status: "FILLED", price: executionPrice, notional, fee };
  } catch (error) {
    await client.query("rollback");
    return { status: "REJECTED", reason: error.message || "INTERNAL_ERROR" };
  } finally {
    client.release();
  }
}

async function runTick() {
  if (market.status !== "OPEN") return;
  market.currentTick += 1;

  const orders = queuedOrders.splice(0, queuedOrders.length);
  const flow = new Map(stocks.map((stock) => [stock.symbol, { buy: 0, sell: 0 }]));

  for (const order of orders) {
    const stock = getStock(order.symbol);
    if (stock) {
      const notional = order.quantity * stock.currentPrice;
      flow.get(order.symbol)[order.side === "BUY" ? "buy" : "sell"] += notional;
    }
    const result = await processOrder(order);
    io.to(`user:${order.userId}`).emit(result.status === "FILLED" ? "order.filled" : "order.rejected", {
      order,
      result
    });
    io.to(`user:${order.userId}`).emit("portfolio.update", await getAccount(order.userId));
  }

  for (const stock of stocks) {
    const f = flow.get(stock.symbol);
    stock.previousPrice = stock.currentPrice;
    stock.currentPrice = calculateNextPrice({
      price: stock.currentPrice,
      buyNotional: f.buy,
      sellNotional: f.sell,
      liquidity: stock.liquidity,
      volatility: stock.volatility,
      maxMovePerTick: stock.maxMovePerTick
    });
    stock.heat = Math.min(100, Math.round((f.buy + f.sell) / stock.liquidity * 1000));
    stock.ticks.push({ tick: market.currentTick, price: stock.currentPrice });
    stock.ticks = stock.ticks.slice(-160);
  }

  const leaderboard = await getLeaderboard(10);
  io.to(`market:${MARKET_ID}`).emit("market.tick", { ...publicMarketState(), leaderboard });
  io.to(`market:${MARKET_ID}`).emit("leaderboard.update", leaderboard);
}

if (require.main === module) {
  createApp()
    .then((server) => {
      server.listen(PORT, () => {
        console.log(`Market War MVP listening on ${PORT}`);
      });
      setInterval(() => {
        runTick().catch((error) => console.error("tick failed", error));
      }, TICK_INTERVAL_MS);
    })
    .catch((error) => {
      console.error("failed to start", error);
      process.exit(1);
    });
}

module.exports = {
  calculateNextPrice,
  calculateSlippage,
  createApp
};
