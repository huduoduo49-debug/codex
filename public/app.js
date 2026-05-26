const state = {
  token: localStorage.getItem("marketWarToken") || "",
  user: null,
  selectedSymbol: "AUR",
  market: null,
  stocks: [],
  account: null,
  socket: null
};

const $ = (id) => document.getElementById(id);
const money = (value) => Number(value || 0).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
const pct = (value) => `${(Number(value || 0) * 100).toFixed(2)}%`;
const uuid = () =>
  window.crypto && crypto.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function toast(message) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  $("toast").appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const response = await fetch(path, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

function setSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem("marketWarToken", token);
  $("authPanel").classList.add("hidden");
  $("gamePanel").classList.remove("hidden");
  $("nickname").textContent = user.nickname;
  $("adminPanel").classList.toggle("hidden", user.role !== "ADMIN");
  connectSocket();
  loadMarket();
}

function clearSession() {
  localStorage.removeItem("marketWarToken");
  state.token = "";
  state.user = null;
  if (state.socket) state.socket.disconnect();
  $("authPanel").classList.remove("hidden");
  $("gamePanel").classList.add("hidden");
}

async function restoreSession() {
  if (!state.token) return;
  try {
    const data = await api("/api/auth/me");
    setSession(state.token, data.user);
  } catch {
    clearSession();
  }
}

function connectSocket() {
  if (state.socket) state.socket.disconnect();
  state.socket = io({ auth: { token: state.token } });
  state.socket.on("connect", () => {
    $("connection").textContent = "在线";
    state.socket.emit("market.join");
  });
  state.socket.on("disconnect", () => ($("connection").textContent = "离线"));
  state.socket.on("market.snapshot", applySnapshot);
  state.socket.on("market.tick", applySnapshot);
  state.socket.on("portfolio.update", (account) => {
    state.account = account;
    renderAccount();
  });
  state.socket.on("leaderboard.update", renderLeaderboard);
  state.socket.on("order.filled", ({ order, result }) => toast(`${order.symbol} ${order.side} 成交 @ ${result.price}`));
  state.socket.on("order.rejected", (payload) => toast(`订单被拒绝：${payload.result?.reason || payload.error || "UNKNOWN"}`));
  state.socket.on("chat.message", addChatMessage);
  state.socket.on("news.flash", (item) => {
    toast(`新闻：${item.title}`);
    state.market.news.unshift(item);
    renderNews();
  });
  state.socket.on("market.status", ({ status }) => ($("marketStatus").textContent = status));
}

async function loadMarket() {
  const data = await api("/api/market");
  applySnapshot(data);
}

function applySnapshot(data) {
  state.market = data.market;
  state.stocks = data.stocks || state.stocks;
  if (data.account) state.account = data.account;
  $("tick").textContent = `Tick ${state.market.currentTick}`;
  $("marketStatus").textContent = state.market.status;
  $("marketIndex").textContent = `指数 ${money(state.market.index)}`;
  renderStocks();
  renderSelected();
  renderAccount();
  renderLeaderboard(data.leaderboard || []);
  renderNews();
}

function renderStocks() {
  $("stocks").innerHTML = "";
  state.stocks.forEach((stock) => {
    const change = stock.changePct || 0;
    const row = document.createElement("button");
    row.className = `stock-row ${stock.symbol === state.selectedSymbol ? "active" : ""}`;
    row.innerHTML = `
      <span>
        <span class="stock-symbol">${stock.symbol}</span>
        <span class="stock-name">${stock.name}</span>
      </span>
      <span class="${change >= 0 ? "up" : "down"}">${money(stock.currentPrice)}<br>${pct(change)}</span>
    `;
    row.onclick = () => {
      state.selectedSymbol = stock.symbol;
      renderStocks();
      renderSelected();
    };
    $("stocks").appendChild(row);
  });
}

function selectedStock() {
  return state.stocks.find((stock) => stock.symbol === state.selectedSymbol) || state.stocks[0];
}

function renderSelected() {
  const stock = selectedStock();
  if (!stock) return;
  $("selectedTitle").textContent = `${stock.symbol} ${stock.name}`;
  $("selectedPrice").textContent = money(stock.currentPrice);
  drawChart(stock);
}

function drawChart(stock) {
  const canvas = $("chart");
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = "rgba(155,178,207,.18)";
  ctx.lineWidth = 1;
  for (let i = 0; i < 6; i += 1) {
    const y = 20 + i * ((height - 40) / 5);
    ctx.beginPath();
    ctx.moveTo(20, y);
    ctx.lineTo(width - 20, y);
    ctx.stroke();
  }
  const ticks = stock.ticks || [];
  if (ticks.length < 2) return;
  const prices = ticks.map((tick) => tick.price);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const range = Math.max(0.01, max - min);
  ctx.strokeStyle = stock.currentPrice >= stock.openingPrice ? "#38d996" : "#ff657a";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ticks.forEach((tick, index) => {
    const x = 24 + (index / Math.max(1, ticks.length - 1)) * (width - 48);
    const y = height - 24 - ((tick.price - min) / range) * (height - 48);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

function renderAccount() {
  if (!state.account) return;
  $("cash").textContent = money(state.account.cash);
  $("equity").textContent = money(state.account.equity);
  $("score").textContent = money(state.account.score);
  const positions = state.account.positions || [];
  $("positions").innerHTML = positions.length
    ? positions
        .map(
          (p) =>
            `<div class="position-row"><strong>${p.symbol}</strong><span>${Number(p.quantity).toFixed(2)} 股</span><span>${money(p.marketValue)}</span></div>`
        )
        .join("")
    : "暂无持仓";
}

function renderLeaderboard(items = []) {
  $("leaderboard").innerHTML = items
    .map((item) => `<li>${item.nickname} · ${money(item.equity)} · ${money(item.score)}</li>`)
    .join("");
}

function renderNews() {
  const news = (state.market && state.market.news) || [];
  $("news").innerHTML = news.map((item) => `<li><strong>${item.title}</strong> ${item.description || ""}</li>`).join("");
}

function addChatMessage(item) {
  const el = document.createElement("div");
  el.className = "chat-msg";
  el.innerHTML = `<strong>${item.nickname}</strong>：${item.message}`;
  $("chatMessages").appendChild(el);
  $("chatMessages").scrollTop = $("chatMessages").scrollHeight;
}

$("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const data = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(form))
    });
    setSession(data.token, data.user);
  } catch (error) {
    toast(`登录失败：${error.message}`);
  }
});

$("registerForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const data = await api("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(Object.fromEntries(form))
    });
    setSession(data.token, data.user);
  } catch (error) {
    toast(`注册失败：${error.message}`);
  }
});

$("orderForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const stock = selectedStock();
  if (!stock) return;
  const submitter = event.submitter;
  const form = new FormData(event.currentTarget);
  try {
    await api("/api/orders", {
      method: "POST",
      body: JSON.stringify({
        symbol: stock.symbol,
        side: submitter.value,
        quantity: Number(form.get("quantity")),
        idempotencyKey: uuid()
      })
    });
    toast(`${stock.symbol} ${submitter.value} 已入队，等待下个 Tick`);
  } catch (error) {
    toast(`下单失败：${error.message}`);
  }
});

$("chatForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const message = String(form.get("message") || "").trim();
  if (message && state.socket) state.socket.emit("chat.send", { message });
  event.currentTarget.reset();
});

$("newsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    await api("/api/admin/news", { method: "POST", body: JSON.stringify(Object.fromEntries(form)) });
    event.currentTarget.reset();
  } catch (error) {
    toast(`发布失败：${error.message}`);
  }
});

document.querySelectorAll(".admin-actions button").forEach((button) => {
  button.addEventListener("click", async () => {
    try {
      await api("/api/admin/market-status", { method: "POST", body: JSON.stringify({ status: button.dataset.status }) });
    } catch (error) {
      toast(`操作失败：${error.message}`);
    }
  });
});

$("logoutBtn").addEventListener("click", clearSession);

restoreSession();
