// Banda Sea FX — live paper-trading tick (Node 22, standard library only).
// One tick: read hourly reference bars, score every pair, apply the equity
// guard, and move positions toward target weights with orders tagged
// mf1.<commit8>.<n>. Forex only (asset_class "fx"). Paper markets only:
// every figure is simulated and no real money moves.
//
// Env: CT_API_KEY, RACE_COMMIT8. Optional: PREDICTED_API_URL, STATE_FILE,
// DRY_RUN=1 (print the plan, place no orders).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  UNIVERSE, PARAMS, targetWeights, guardState, sessionPhase, tradingDayKey,
  planOrders, formatQty,
} from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_FILE = process.env.STATE_FILE?.trim() || resolve('../private/state.json');

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${need('CT_API_KEY')}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`predicted.gg HTTP ${res.status} ${path}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

/** Hourly closes from Yahoo Finance chart bars (predicted.gg serves no quotes). */
async function hourlyCloses(yahooSymbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=1mo&interval=60m`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${yahooSymbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  return closes.filter((c) => Number.isFinite(c) && c > 0);
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), dayKey: null, dayStartEquity: null, peakEquity: null, pausedDay: null };
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const dryRun = process.env.DRY_RUN === '1';
  const phase = sessionPhase();
  const state = loadState();
  const dayKey = tradingDayKey();

  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('Account equity unavailable');
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
  }
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

  const positions = {};
  for (const p of posList.items ?? []) {
    let qty = Number(p.qty ?? 0);
    if ((p.side === 'short' || p.direction === 'short') && qty > 0) qty = -qty;
    positions[String(p.symbol)] = { qty, qtyText: String(p.qty ?? '0') };
  }

  const series = {};
  const prices = {};
  const refPrices = {};
  for (const pair of UNIVERSE) {
    try {
      const closes = await hourlyCloses(pair.yahoo);
      series[pair.symbol] = closes;
      prices[pair.symbol] = closes[closes.length - 1];
      refPrices[pair.symbol.replace(/\..*$/, '')] = prices[pair.symbol];
    } catch (err) {
      console.error(`price fetch failed ${pair.symbol}: ${err.message}`);
    }
  }

  const guard = guardState({
    equity,
    dayStartEquity: state.dayStartEquity ?? equity,
    peakEquity: state.peakEquity ?? equity,
  });
  const flatten = phase === 'flatten' || guard.flatten || state.pausedDay === dayKey;
  if (guard.flatten) state.pausedDay = dayKey;

  let weights = {};
  let rows = [];
  let gross = 0;
  let conviction = null;
  let netUsd = null;
  if (flatten) {
    for (const pair of UNIVERSE) weights[pair.symbol] = 0;
  } else {
    const params = { ...PARAMS, grossBudget: PARAMS.grossBudget * guard.multiplier };
    ({ weights, rows, gross, conviction, netUsd } = targetWeights(series, params));
  }

  console.log(JSON.stringify({
    phase, dayKey, equity, dayReturn: guard.dayReturn ?? 0, guardMultiplier: guard.multiplier,
    flatten, grossBudget: PARAMS.grossBudget, gross, conviction, netUsd,
    scores: Object.fromEntries(rows.map((r) => [r.symbol, Number(r.score.toFixed(3))])),
    weights: Object.fromEntries(Object.entries(weights).map(([k, v]) => [k, Number(v.toFixed(3))])),
    positions: Object.fromEntries(Object.entries(positions).map(([k, v]) => [k, v.qty])),
  }));

  if (phase === 'closed' || phase === 'rollover') {
    console.log(`market ${phase}: no orders`);
    saveState(state);
    return;
  }

  const orders = planOrders({ equity, positions, weights, prices, refPrices });
  console.log(`planned ${orders.length} order(s)`);
  const pairBySymbol = Object.fromEntries(UNIVERSE.map((p) => [p.symbol, p]));
  const closedSymbols = new Map();

  for (const order of orders) {
    if (order.kind === 'open' && closedSymbols.has(order.symbol) && !dryRun) {
      // Only open the flipped side once the close actually filled.
      if (!closedSymbols.get(order.symbol)) continue;
    }
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const qtyText = order.qtyText ?? formatQty(order.qty, pairBySymbol[order.symbol].qtyIncrement);
    if (dryRun) {
      console.log(`DRY ${order.side} ${qtyText} ${order.symbol} (~$${order.usd.toFixed(0)}) id=${clientOrderId} kind=${order.kind}`);
      continue;
    }
    try {
      const accepted = await api('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId,
          symbol: order.symbol,
          asset_class: 'fx',
          side: order.side,
          type: 'market',
          qty: qtyText,
          time_in_force: 'gtc',
        }),
      });
      const o = accepted.order ?? {};
      console.log(`${order.side} ${qtyText} ${order.symbol} id=${clientOrderId} status=${o.status} filled_qty=${o.filled_qty ?? '?'} kind=${order.kind}`);
      if (order.kind === 'close') {
        const filled = Math.abs(Number(o.filled_qty ?? 0));
        closedSymbols.set(order.symbol, filled >= Math.abs(order.qty) * 0.99);
      }
    } catch (err) {
      console.error(`order refused ${order.symbol} ${order.side}: ${err.message}`);
      if (order.kind === 'close') closedSymbols.set(order.symbol, false);
    }
    saveState(state);
  }
  saveState(state);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
