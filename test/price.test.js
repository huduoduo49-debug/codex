const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateNextPrice, calculateSlippage } = require("../server");

test("calculateNextPrice rises on buy pressure", () => {
  const next = calculateNextPrice({ price: 100, buyNotional: 9000, sellNotional: 1000, liquidity: 100000, volatility: 0, maxMovePerTick: 0.08 });
  assert.ok(next > 100);
});

test("calculateNextPrice falls on sell pressure", () => {
  const next = calculateNextPrice({ price: 100, buyNotional: 1000, sellNotional: 9000, liquidity: 100000, volatility: 0, maxMovePerTick: 0.08 });
  assert.ok(next < 100);
});

test("calculateNextPrice respects maxMovePerTick", () => {
  const next = calculateNextPrice({ price: 100, buyNotional: 1_000_000, sellNotional: 0, liquidity: 1000, volatility: 0, maxMovePerTick: 0.05 });
  assert.equal(next, 105);
});

test("calculateSlippage caps large orders", () => {
  assert.equal(calculateSlippage(1_000_000, 1000, 0.015), 0.015);
});
