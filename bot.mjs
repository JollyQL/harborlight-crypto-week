// Harborlight Crypto Week: live spot bot for predicted-crypto-week-02.
// MPPM(gamma=10) punishes variance far more than it rewards return, so this
// bot trades small: EMA momentum on BTC/ETH/SOL spot, per-name cap 10% of
// equity, gross cap 24%, position size scaled down as realized volatility
// rises, a 1.2% drawdown pause, and a hard flatten before the deadline.
// Prices: Kraken public ticker. Orders: predicted.gg paper trading only,
// every order tagged mf1.<commit8>.<n>. No secrets in this file; the agent
// key arrives via CT_API_KEY and the commit tag via RACE_COMMIT8.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const SYMBOLS = (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD')
  .split(',').map((s) => s.trim()).filter(Boolean);
const PER_NAME_CAP = 0.10;
const GROSS_CAP = 0.24;
const FLATTEN_AT = Date.parse(process.env.FLATTEN_AT ?? '2027-01-04T20:30:00Z');
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC ?? process.env.POLL_INTERVAL_SEC ?? 300));
const STATE_FILE = process.env.STATE_FILE ?? '';
const MIN_TRADE_FRAC = 0.008;

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function krakenPrices(symbols) {
  const query = symbols.map((s) => s.replace('-', '/')).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken: ${(doc.error ?? []).join(', ') || 'no result'}`);
  const out = new Map();
  for (const symbol of symbols) {
    const t = doc.result[symbol.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) out.set(symbol, (ask + bid) / 2);
  }
  return out;
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

// Momentum strength in [-1, 1] plus a volatility estimate from log returns.
function signalAndVol(prices) {
  if (prices.length < 14) return null;
  const fast = ema(prices, 5);
  const slow = ema(prices, 14);
  const diff = (fast - slow) / slow;
  const rets = [];
  for (let i = 1; i < prices.length; i++) rets.push(Math.log(prices[i] / prices[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  const strength = Math.max(-1, Math.min(1, diff / 0.006));
  return { strength, vol };
}

function loadState() {
  if (!STATE_FILE) return { seq: Math.floor(Date.now() / 1000), peak: 0, cooldownUntil: 0 };
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return { seq: Number(s.seq) || Math.floor(Date.now() / 1000), peak: Number(s.peak) || 0, cooldownUntil: Number(s.cooldownUntil) || 0 };
  } catch {
    return { seq: Math.floor(Date.now() / 1000), peak: 0, cooldownUntil: 0 };
  }
}

function saveState(state) {
  if (!STATE_FILE) return;
  try {
    writeFileSync(STATE_FILE, JSON.stringify({ seq: state.seq, peak: state.peak, cooldownUntil: state.cooldownUntil }));
  } catch (err) {
    console.error(`state save failed: ${err.message}`);
  }
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, ...order }),
  });
  const status = accepted.order?.status ?? 'accepted';
  console.log(`${new Date().toISOString()} ${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty} id=${clientOrderId} status=${status}`);
  saveState(state);
  return accepted;
}

async function tick(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  state.peak = Math.max(state.peak, equity);
  const drawdown = state.peak > 0 ? (state.peak - equity) / state.peak : 0;
  if (drawdown > 0.012 && Date.now() > state.cooldownUntil) {
    state.cooldownUntil = Date.now() + 2 * 3600_000;
    console.log(`${new Date().toISOString()} drawdown ${(drawdown * 100).toFixed(2)}% - pausing new risk 2h`);
  }
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]));
  const prices = await krakenPrices(SYMBOLS);
  const flattening = Date.now() >= FLATTEN_AT;
  const paused = Date.now() < state.cooldownUntil;

  // First pass: target notionals, then scale to the gross cap.
  const plans = [];
  for (const symbol of SYMBOLS) {
    const price = prices.get(symbol);
    if (!price) continue;
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 3 * POLL_SEC * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 48) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    let target = 0;
    if (!flattening && !paused) {
      const sv = signalAndVol(hist);
      if (sv && sv.strength > 0.15) {
        const volScale = Math.max(0.35, Math.min(1, 0.004 / Math.max(sv.vol, 0.0005)));
        target = equity * PER_NAME_CAP * sv.strength * volScale;
      } else if (!sv && pos.qty > 0) {
        target = pos.qty * price; // warming up: hold what is open
      }
    }
    plans.push({ symbol, price, pos, target });
  }
  const gross = plans.reduce((a, p) => a + Math.max(0, p.target), 0);
  const grossScale = gross > equity * GROSS_CAP ? (equity * GROSS_CAP) / gross : 1;

  for (const plan of plans) {
    const target = plan.target * grossScale;
    const current = plan.pos.qty * plan.price;
    const delta = target - current;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC && !(flattening && plan.pos.qty > 0)) {
      console.log(`${new Date().toISOString()} ${plan.symbol} ${plan.price} target% ${(100 * target / equity).toFixed(1)} heldQty ${plan.pos.qty} equity ${equity.toFixed(2)}`);
      continue;
    }
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol: plan.symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: delta.toFixed(2), time_in_force: 'gtc' });
      } else if (plan.pos.qty > 0) {
        const sellQty = target <= 0 ? plan.pos.qtyText : (Math.floor(Math.min(plan.pos.qty, -delta / plan.price) * 1e6) / 1e6).toFixed(6);
        if (Number(sellQty) > 0) {
          await placeOrder(state, { symbol: plan.symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: sellQty, time_in_force: 'gtc' });
        }
      }
    } catch (err) {
      console.error(`${new Date().toISOString()} ${plan.symbol} order refused: ${err.message}`);
    }
  }
  saveState(state);
}

async function main() {
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    history: new Map(),
    ...loadState(),
  };
  if (!/^[0-9a-f]{8}$/.test(state.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  console.log(`Harborlight Crypto Week starting, commit8 ${state.commit8} flatten ${new Date(FLATTEN_AT).toISOString()}`);
  while (true) {
    try {
      await tick(state);
    } catch (err) {
      console.error(`${new Date().toISOString()} tick error ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
