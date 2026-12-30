import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIVERSE, PARAMS, trendScore, targetWeights, guardState, sessionPhase,
  tradingDayKey, planOrders, formatQty, mppmGamma10, unitValueUsd, usdExposure,
} from '../node/strategy.mjs';
import { bindNonce, base32Lower } from '../node/bind.mjs';

const ramp = (start, step, n = 140) => Array.from({ length: n }, (_, i) => start * Math.exp(step * i));
const flat = (price, n = 140) => Array.from({ length: n }, () => price);

test('trend score follows direction and stays bounded', () => {
  assert.ok(trendScore(ramp(1.05, 0.0006)) > 0.3);
  assert.ok(trendScore(ramp(1.10, -0.0006)) < -0.3);
  assert.equal(trendScore(flat(1.05)), 0);
  assert.equal(trendScore([1, 2, 3]), 0);
});

test('target weights respect gross budget and per-pair cap', () => {
  const series = Object.fromEntries(UNIVERSE.map((p, i) => [p.symbol, ramp(1 + i * 0.2, i % 2 ? -0.0005 : 0.0005)]));
  const { weights, gross } = targetWeights(series);
  assert.ok(gross <= PARAMS.grossBudget + 1e-9);
  for (const w of Object.values(weights)) assert.ok(Math.abs(w) <= PARAMS.perPairCap + 1e-9);
});

test('guard cuts gross on a bad day, flattens on a stop day, locks a strong day', () => {
  assert.equal(guardState({ equity: 100000, dayStartEquity: 100000, peakEquity: 100000 }).multiplier, 1);
  assert.equal(guardState({ equity: 98900, dayStartEquity: 100000, peakEquity: 100000 }).multiplier, 0.35);
  assert.equal(guardState({ equity: 98100, dayStartEquity: 100000, peakEquity: 100000 }).flatten, true);
  assert.equal(guardState({ equity: 101300, dayStartEquity: 100000, peakEquity: 101300 }).multiplier, 0.55);
  assert.equal(guardState({ equity: 102300, dayStartEquity: 100000, peakEquity: 102300 }).multiplier, 0.3);
});

test('dollar-bloc cap binds when every dollar pair agrees', () => {
  const series = {};
  for (const pair of UNIVERSE) {
    // Strong dollar: XXX/USD falls, USD/XXX rises, crosses drift up gently.
    const step = pair.quote === 'USD' ? -0.0006 : pair.base === 'USD' ? 0.0006 : 0.0002;
    series[pair.symbol] = ramp(1.2, step);
  }
  const { weights, gross, netUsd } = targetWeights(series);
  assert.ok(Math.abs(netUsd) <= PARAMS.netUsdCap + 1e-9, `netUsd ${netUsd}`);
  assert.ok(gross > 2, `gross ${gross} should still use the crosses`);
  assert.equal(usdExposure({ base: 'EUR', quote: 'USD' }, 0.5), -0.5);
  assert.equal(usdExposure({ base: 'USD', quote: 'JPY' }, 0.5), 0.5);
  assert.equal(usdExposure({ base: 'EUR', quote: 'GBP' }, 0.5), 0);
});

test('calendar: New Year closure, rollover, flatten, trading day key', () => {
  assert.equal(sessionPhase(new Date('2026-12-30T15:00:00Z')), 'trade'); // 10:00 NY
  assert.equal(sessionPhase(new Date('2026-12-31T21:30:00Z')), 'flatten'); // 16:30 NY Dec 31
  assert.equal(sessionPhase(new Date('2027-01-01T15:00:00Z')), 'closed');
  assert.equal(sessionPhase(new Date('2027-01-03T21:00:00Z')), 'closed'); // 16:00 NY Jan 3
  assert.equal(sessionPhase(new Date('2027-01-03T23:00:00Z')), 'trade'); // 18:00 NY Jan 3
  assert.equal(sessionPhase(new Date('2027-01-04T21:30:00Z')), 'flatten'); // 16:30 NY Jan 4
  assert.equal(sessionPhase(new Date('2026-12-30T22:00:00Z')), 'rollover'); // 17:00 NY
  assert.equal(tradingDayKey(new Date('2026-12-30T15:00:00Z')), '2026-12-30');
  assert.equal(tradingDayKey(new Date('2026-12-30T23:00:00Z')), '2026-12-31');
});

test('planOrders tranches openings under the single-order cap', () => {
  const prices = Object.fromEntries(UNIVERSE.map((p) => [p.symbol, 1.1]));
  const weights = Object.fromEntries(UNIVERSE.map((p) => [p.symbol, 0.5]));
  const orders = planOrders({ equity: 100000, positions: {}, weights, prices });
  assert.ok(orders.length >= UNIVERSE.length);
  for (const o of orders) assert.ok(o.usd <= PARAMS.orderCap * 100000 + 1e-6);
});

test('planOrders closes exactly before flipping sign', () => {
  const prices = Object.fromEntries(UNIVERSE.map((p) => [p.symbol, 1.0]));
  const symbol = UNIVERSE[0].symbol;
  const weights = { [symbol]: -0.4 };
  const positions = { [symbol]: { qty: 40000, qtyText: '40000' } };
  const orders = planOrders({ equity: 100000, positions, weights, prices });
  assert.equal(orders[0].kind, 'close');
  assert.equal(orders[0].side, 'sell');
  assert.equal(orders[0].qty, 40000);
  assert.ok(orders.slice(1).every((o) => o.side === 'sell' && o.kind === 'open'));
});

test('unit value and qty formatting', () => {
  assert.equal(unitValueUsd({ symbol: 'EUR-USD.X', base: 'EUR', quote: 'USD' }, 1.1), 1.1);
  assert.equal(unitValueUsd({ symbol: 'USD-CAD.X', base: 'USD', quote: 'CAD' }, 1.44), 1);
  assert.equal(formatQty(123.9, 1), '123');
  assert.equal(formatQty(0, 1), '0');
  assert.ok(Math.abs(unitValueUsd({ symbol: 'EUR-GBP.X', base: 'EUR', quote: 'GBP' }, 0.83, { 'GBP-USD': 1.27 }) - 1.0541) < 1e-9);
  assert.ok(Math.abs(unitValueUsd({ symbol: 'EUR-JPY.X', base: 'EUR', quote: 'JPY' }, 172, { 'USD-JPY': 162 }) - 172 / 162) < 1e-9);
});

test('MPPM gamma 10 rewards steady gains and punishes variance', () => {
  assert.ok(Math.abs(mppmGamma10([0, 0, 0, 0, 0])) < 1e-9);
  const steady = mppmGamma10([0.004, 0.004, 0.004, 0.004, 0.004]);
  const wild = mppmGamma10([0.03, -0.02, 0.03, -0.02, 0]);
  assert.ok(steady > 0.8);
  assert.ok(wild < steady);
});

test('bind nonce format', () => {
  const nonce = bindNonce('predicted-forex-week-01', 'account-id', 'agt_example');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(base32Lower(Buffer.from('hello')).length, 8);
});
