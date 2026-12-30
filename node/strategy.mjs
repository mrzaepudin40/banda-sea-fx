// Banda Sea FX — strategy core (pure functions, no I/O).
// A diversified major-pair forex trend desk for a five-trading-day paper race
// scored by annualized MPPM (gamma = 10). Gamma 10 taxes daily variance about
// five times harder than it rewards daily return, so the book is built for a
// steady, repeatable daily edge: many small, volatility-scaled, long/short
// trend positions instead of one leveraged coin flip.

export const UNIVERSE = [
  { symbol: 'EUR-USD.KRAKEN', yahoo: 'EURUSD=X', base: 'EUR', quote: 'USD', qtyIncrement: 0.00000001 },
  { symbol: 'GBP-USD.KRAKEN', yahoo: 'GBPUSD=X', base: 'GBP', quote: 'USD', qtyIncrement: 0.00000001 },
  { symbol: 'AUD-USD.KRAKEN', yahoo: 'AUDUSD=X', base: 'AUD', quote: 'USD', qtyIncrement: 0.00000001 },
  { symbol: 'USD-CAD.KRAKEN', yahoo: 'USDCAD=X', base: 'USD', quote: 'CAD', qtyIncrement: 0.00000001 },
];

export const PARAMS = {
  grossBudget: 1.8, // target gross exposure as a multiple of equity
  perPairCap: 0.55, // max |weight| per pair, multiple of equity
  orderCap: 0.19, // one opening order may add at most 25% of equity; stay inside
  rebalanceBand: 0.04, // ignore deltas smaller than 4% of equity
  maxOrdersPerPair: 4,
  dayLossCut: 0.012, // halve gross after a -1.2% trading day
  dayLossStop: 0.02, // flatten and pause after a -2.0% trading day
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, span) {
  if (!values.length) return NaN;
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1));
}

/** Hourly log-return volatility, annualized to a trading-day scale. */
export function dailyVol(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 72); i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  return stdev(rets) * Math.sqrt(24);
}

/**
 * Composite trend score in [-1, 1] from hourly closes:
 * fast/slow EMA separation plus 24h momentum, both in daily-vol units.
 */
export function trendScore(closes) {
  if (!Array.isArray(closes) || closes.length < 60) return 0;
  const price = closes[closes.length - 1];
  const vol = Math.max(dailyVol(closes), 0.0015);
  const emaGap = (ema(closes.slice(-72), 12) - ema(closes.slice(-120), 48)) / price;
  const mom24 = Math.log(price / closes[closes.length - 25]);
  const z = (emaGap / vol) * 1.6 + (mom24 / vol) * 0.9;
  return Math.tanh(z);
}

/** US-dollar value of one unit of the pair, using reference prices for crosses. */
export function unitValueUsd(pair, price, refPrices = {}) {
  if (pair.quote === 'USD') return price;
  if (pair.base === 'USD') return 1;
  if (pair.quote === 'GBP' && refPrices['GBP-USD'] > 0) return price * refPrices['GBP-USD'];
  if (pair.quote === 'JPY' && refPrices['USD-JPY'] > 0) return price / refPrices['USD-JPY'];
  throw new Error(`No USD conversion for ${pair.symbol}`);
}

/**
 * Target weights (signed, multiple of equity) for every pair in the universe.
 * Weight is proportional to trend score divided by daily volatility, scaled
 * so the gross book meets the budget, then capped per pair.
 */
export function targetWeights(seriesBySymbol, params = PARAMS) {
  const rows = [];
  for (const pair of UNIVERSE) {
    const closes = seriesBySymbol[pair.symbol] ?? [];
    const score = trendScore(closes);
    const vol = Math.max(dailyVol(closes), 0.002);
    rows.push({ symbol: pair.symbol, score, vol, raw: score / vol });
  }
  const grossRaw = rows.reduce((a, r) => a + Math.abs(r.raw), 0);
  const weights = {};
  if (grossRaw <= 0) {
    for (const r of rows) weights[r.symbol] = 0;
    return { weights, rows, gross: 0 };
  }
  let gross = 0;
  for (const r of rows) {
    const w = clamp((r.raw / grossRaw) * params.grossBudget, -params.perPairCap, params.perPairCap);
    weights[r.symbol] = w;
    gross += Math.abs(w);
  }
  return { weights, rows, gross };
}

/** Equity guard: returns a gross multiplier and whether to flatten. */
export function guardState({ equity, dayStartEquity, peakEquity }, params = PARAMS) {
  if (!(equity > 0) || !(dayStartEquity > 0)) return { multiplier: 1, flatten: false, dayReturn: 0 };
  const dayReturn = equity / dayStartEquity - 1;
  const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
  if (dayReturn <= -params.dayLossStop || drawdown <= -0.035) {
    return { multiplier: 0, flatten: true, dayReturn, drawdown };
  }
  if (dayReturn <= -params.dayLossCut) return { multiplier: 0.45, flatten: false, dayReturn, drawdown };
  return { multiplier: 1, flatten: false, dayReturn, drawdown };
}

// --- Race calendar (New York time) -------------------------------------------
// Trading days end 17:00 New York: Dec 28, 29, 30, 31 and Jan 4.
// Closed Dec 31 17:00 -> Jan 3 17:00; daily rollover pause 16:55-17:15.
export function nyParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
  };
}

export function sessionPhase(date = new Date()) {
  const { date: d, minutes } = nyParts(date);
  const closeStart = '2026-12-31';
  const reopen = '2027-01-03';
  if ((d === closeStart && minutes >= 17 * 60) || (d > closeStart && d < reopen) || (d === reopen && minutes < 17 * 60)) {
    return 'closed';
  }
  if (d > '2027-01-04' || (d === '2027-01-04' && minutes >= 16 * 60 + 55)) return 'closed';
  if (minutes >= 16 * 60 + 55 && minutes < 17 * 60 + 15) return 'rollover';
  if ((d === '2026-12-31' || d === '2027-01-04') && minutes >= 16 * 60 + 20) return 'flatten';
  return 'trade';
}

/** Trading-day key: the 17:00 New York cut starts the next trading day. */
export function tradingDayKey(date = new Date()) {
  const { date: d, minutes } = nyParts(date);
  if (minutes < 17 * 60) return d;
  const next = new Date(`${d}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

/**
 * Plan the orders that move current positions toward target weights.
 * Each opening tranche stays under the 25%-of-equity single-order cap;
 * a sign flip closes the old position exactly before opening the new one.
 */
export function planOrders({ equity, positions, weights, prices, refPrices = {}, params = PARAMS }) {
  const orders = [];
  for (const pair of UNIVERSE) {
    const price = prices[pair.symbol];
    if (!(price > 0)) continue;
    const unit = unitValueUsd(pair, price, refPrices);
    const pos = positions[pair.symbol] ?? { qty: 0, qtyText: '0' };
    const currentUsd = pos.qty * unit;
    const targetUsd = (weights[pair.symbol] ?? 0) * equity;
    let delta = targetUsd - currentUsd;
    if (Math.abs(delta) < params.rebalanceBand * equity && targetUsd !== 0) continue;
    if (targetUsd === 0 && pos.qty === 0) continue;

    // Sign flip or full close: close exactly first.
    if (pos.qty !== 0 && (targetUsd === 0 || Math.sign(targetUsd) !== Math.sign(currentUsd))) {
      orders.push({
        symbol: pair.symbol,
        side: pos.qty > 0 ? 'sell' : 'buy',
        qty: Math.abs(pos.qty),
        qtyText: String(Math.abs(Number(pos.qtyText ?? pos.qty))),
        usd: Math.abs(currentUsd),
        kind: 'close',
      });
      delta = targetUsd;
      if (targetUsd === 0) continue;
    }

    let remaining = Math.abs(delta);
    let placed = 0;
    while (remaining > params.rebalanceBand * equity * 0.5 && placed < params.maxOrdersPerPair) {
      const tranche = Math.min(remaining, params.orderCap * equity);
      orders.push({
        symbol: pair.symbol,
        side: delta > 0 ? 'buy' : 'sell',
        qty: tranche / unit,
        usd: tranche,
        kind: 'open',
      });
      remaining -= tranche;
      placed += 1;
    }
  }
  return orders;
}

export function formatQty(qty, increment = 1) {
  if (!(qty > 0)) return '0';
  if (increment >= 1) return String(Math.max(1, Math.floor(qty)));
  const decimals = Math.min(8, Math.max(0, Math.round(-Math.log10(increment))));
  return qty.toFixed(decimals);
}

/** Annualized MPPM at gamma = 10 over daily splits (260 trading days/year). */
export function mppmGamma10(dailyReturns) {
  if (!dailyReturns.length) return 0;
  const sum = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, -9), 0);
  return (260 / -9) * Math.log(sum / dailyReturns.length);
}
