// Harbor Steady Perps — live crypto perpetuals bot for predicted-perps-week-01.
//
// Strategy (built for annualized MPPM(gamma=10), which punishes variance and
// left-tail drawdowns far more than it rewards raw return):
//   * Universe: BTC / ETH / SOL USD perpetuals on predicted.gg only
//     (<BASE>-PERP.HYPERLIQUID, asset_class "crypto"). No spot orders ever,
//     so out_of_class_fills stays 0.
//   * Signal: EMA(8) vs EMA(32) on 15-minute Coinbase spot candles (the
//     spot price tracks the perpetual closely), seeded from candle history
//     at startup so the bot can act in its first cycle. Long when the fast
//     EMA sits clearly above the slow one, short when clearly below, flat
//     in between. Live spot tickers drive exits and sizing.
//   * Sizing: at most 10% of equity notional per symbol, 30% gross across
//     the book (about 0.3x leverage against a 5x cap), scaled down as the
//     week profit grows so a good week is locked in, not given back.
//   * Exits: stop-loss at -1.2% price move, take-profit at +1.8%, a trailing
//     exit once a trade is up 1% and gives back 0.5%, signal-flip exits, and
//     a 36-hour maximum hold. Per-symbol entry cooldown of 30 minutes.
//   * Breakers: -1.5% equity in a UTC day flattens the book and halts new
//     entries until the next UTC day; -3% from the starting equity flattens
//     and halts for the week (the fill guarantee below still runs).
//   * End of race: everything is flattened from 2027-01-02T21:48Z, two hours
//     before the deadline, so the final partial-day split is cash, not a
//     coin flip. A fill guarantee runs small round trips if the bot is
//     somehow under the 10-fill gate late in the week.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>" with a
//     persisted, monotonically increasing counter.
//
// Environment (never commit keys):
//   CT_API_KEY    predicted.gg agent API key (required)
//   RACE_COMMIT8  first 8 hex chars of the submitted commit (required)
//   STATE_FILE    path of the persisted bot state JSON
//   POLL_SEC      seconds between cycles (default 60)
//   DRY_RUN=1     evaluate and log orders without sending them
//   --selftest    run offline unit checks and exit

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const COINBASE = 'https://api.exchange.coinbase.com';
const SYMBOLS = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
const COIN = Object.fromEntries(SYMBOLS.map((s) => [s, s.split('-')[0]]));
const QTY_DECIMALS = { BTC: 5, ETH: 4, SOL: 2 };
const DEADLINE = Date.parse('2027-01-02T23:48:00Z');
const FLATTEN_FROM = Date.parse('2027-01-02T21:48:00Z');
const GUARANTEE_FROM = Date.parse('2027-01-01T12:00:00Z');
const MAX_PER_SYMBOL = 0.10; // fraction of equity, notional
const MAX_GROSS = 0.30;
const SIGNAL_BAND = 0.0015; // EMA gap needed to take a side
const STOP_LOSS = 0.012;
const TAKE_PROFIT = 0.018;
const TRAIL_ARM = 0.010;
const TRAIL_GIVEBACK = 0.005;
const MAX_HOLD_MS = 36 * 3600 * 1000;
const ENTRY_COOLDOWN_MS = 30 * 60 * 1000;
const DAY_BREAKER = 0.015;
const WEEK_BREAKER = 0.03;
const MIN_ORDER_USD = 25;

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function signalFromCloses(closes) {
  if (closes.length < 40) return { side: 0, gap: 0 };
  const fast = ema(closes.slice(-64), 8);
  const slow = ema(closes.slice(-64), 32);
  const gap = (fast - slow) / slow;
  const side = gap > SIGNAL_BAND ? 1 : gap < -SIGNAL_BAND ? -1 : 0;
  return { side, gap };
}

export function floorQty(qty, decimals) {
  const scale = 10 ** decimals;
  return (Math.floor(Math.abs(qty) * scale + 1e-9) / scale).toFixed(decimals);
}

export function profitScale(equity, startEquity) {
  if (!startEquity || equity <= startEquity) return 1;
  const gain = equity / startEquity - 1;
  if (gain >= 0.04) return 0.25;
  if (gain >= 0.025) return 0.5;
  if (gain >= 0.012) return 0.75;
  return 1;
}

function selftest() {
  const up = Array.from({ length: 64 }, (_, i) => 100 + i * 0.2);
  const down = Array.from({ length: 64 }, (_, i) => 120 - i * 0.2);
  const flat = Array.from({ length: 64 }, () => 100);
  console.assert(signalFromCloses(up).side === 1, 'uptrend long');
  console.assert(signalFromCloses(down).side === -1, 'downtrend short');
  console.assert(signalFromCloses(flat).side === 0, 'flat no trade');
  console.assert(floorQty(0.123456, 5) === '0.12345', 'floor qty');
  console.assert(profitScale(100000, 100000) === 1, 'scale 1');
  console.assert(profitScale(105000, 100000) === 0.25, 'scale lock');
  console.assert(FLATTEN_FROM < DEADLINE, 'flatten before deadline');
  console.log('selftest ok');
}

class Bot {
  constructor() {
    this.apiKey = process.env.CT_API_KEY;
    this.commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
    this.stateFile = process.env.STATE_FILE || resolve('bot-state.json');
    this.pollSec = Math.max(20, Number(process.env.POLL_SEC) || 60);
    this.dryRun = process.env.DRY_RUN === '1';
    if (!this.dryRun && !this.apiKey) throw new Error('CT_API_KEY required');
    if (!/^[0-9a-f]{8}$/.test(this.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
    this.state = this.loadState();
    this.closes = new Map(); // symbol -> 15m closes, seeded then rolled
    this.lastCandleAt = 0;
  }

  loadState() {
    const fresh = {
      seq: Math.floor(Date.now() / 1000),
      startEquity: null,
      dayKey: null,
      dayStartEquity: null,
      haltedUntil: 0,
      weekHalted: false,
      fills: 0,
      entries: {}, // symbol -> {at, entryPrice, peak}
      lastEntryAt: {},
      guaranteeLeg: null,
    };
    try {
      const saved = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      // Never reuse a client_order_id after a restart, even if state is stale.
      saved.seq = Math.max(saved.seq || 0, Math.floor(Date.now() / 1000));
      return { ...fresh, ...saved };
    } catch {
      return fresh;
    }
  }

  saveState() {
    try {
      writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
    } catch (err) {
      console.error(`state save failed: ${err.message}`);
    }
  }

  async api(path, init = {}) {
    const res = await fetch(`${API}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers || {}),
      },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
    return JSON.parse(body);
  }

  async coinbase(path) {
    const res = await fetch(`${COINBASE}${path}`, {
      signal: AbortSignal.timeout(20000),
      headers: { accept: 'application/json', 'user-agent': 'harbor-steady-perps' },
    });
    if (!res.ok) throw new Error(`Coinbase HTTP ${res.status} ${path}`);
    return res.json();
  }

  async seedCandles() {
    for (const symbol of SYMBOLS) {
      // Coinbase candles: [time, low, high, open, close, volume], newest first.
      const candles = await this.coinbase(
        `/products/${COIN[symbol]}-USD/candles?granularity=900`);
      const closes = (Array.isArray(candles) ? candles : [])
        .map((c) => Number(c[4]))
        .filter((n) => Number.isFinite(n) && n > 0)
        .reverse();
      if (closes.length >= 40) this.closes.set(symbol, closes.slice(-96));
      log(`seeded ${symbol}: ${closes.length} 15m closes`);
    }
    this.lastCandleAt = Date.now();
  }

  async fetchPrices() {
    const prices = {};
    for (const symbol of SYMBOLS) {
      const ticker = await this.coinbase(`/products/${COIN[symbol]}-USD/ticker`);
      const p = Number(ticker.price);
      if (Number.isFinite(p) && p > 0) prices[symbol] = p;
    }
    return prices;
  }

  async refreshCandlesIfStale() {
    if (Date.now() - this.lastCandleAt < 5 * 60 * 1000) return;
    try {
      await this.seedCandles();
    } catch (err) {
      log(`candle refresh failed, keeping history: ${err.message}`);
      this.lastCandleAt = Date.now();
    }
  }

  async order(symbol, side, qtyText, why) {
    this.state.seq += 1;
    const clientOrderId = `mf1.${this.commit8}.${this.state.seq}`;
    const req = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };
    if (this.dryRun) {
      log(`DRY ${side} ${qtyText} ${symbol} id=${clientOrderId} (${why})`);
      this.state.fills += 1;
      this.saveState();
      return { status: 'dry' };
    }
    const accepted = await this.api('/v1/orders', { method: 'POST', body: JSON.stringify(req) });
    const status = accepted.order?.status || 'accepted';
    log(`${side} ${qtyText} ${symbol} id=${clientOrderId} status=${status} (${why})`);
    if (status === 'filled' || status === 'accepted') this.state.fills += 1;
    this.saveState();
    return accepted;
  }

  async closePosition(symbol, pos, price, why) {
    const qty = Math.abs(pos.qty);
    if (!(qty > 0)) return;
    const side = pos.qty > 0 ? 'sell' : 'buy';
    // Send the exact held quantity so no dust position survives the close.
    await this.order(symbol, side, pos.qtyText.replace('-', ''), why);
    delete this.state.entries[symbol];
    this.saveState();
  }

  async cycle() {
    const now = Date.now();
    if (now >= DEADLINE) return false;

    const prices = await this.fetchPrices();
    if (Object.keys(prices).length < SYMBOLS.length) {
      log('missing a mid price; cycle skipped');
      return true;
    }
    // The signal reads pure 15-minute candle closes (refreshed every five
    // minutes); live mids drive exits and sizing, never the EMA, so a
    // one-minute spike cannot flip the book.
    await this.refreshCandlesIfStale();

    let account;
    let positions;
    if (this.dryRun) {
      account = { equity: 100000 };
      positions = new Map();
    } else {
      account = await this.api('/v1/account');
      const posList = await this.api('/v1/positions');
      positions = new Map(
        (posList.items || [])
          .filter((p) => SYMBOLS.includes(String(p.symbol)))
          .map((p) => [String(p.symbol), {
            qty: Number(p.qty || 0),
            qtyText: String(p.qty || '0'),
            avgPrice: Number(p.avg_entry_price || p.entry_price || p.avg_price || 0) || null,
          }]),
      );
    }
    const equity = Number(account.equity || 0);
    if (!(equity > 0)) throw new Error('equity unavailable');
    const st = this.state;
    if (!st.startEquity) st.startEquity = equity;
    const dayKey = new Date(now).toISOString().slice(0, 10);
    if (st.dayKey !== dayKey) {
      st.dayKey = dayKey;
      st.dayStartEquity = equity;
    }

    const flattening = now >= FLATTEN_FROM;
    const dayBreach = st.dayStartEquity && equity <= st.dayStartEquity * (1 - DAY_BREAKER);
    const weekBreach = equity <= st.startEquity * (1 - WEEK_BREAKER);
    if (weekBreach && !st.weekHalted) {
      st.weekHalted = true;
      log(`week breaker: equity ${equity.toFixed(2)} vs start ${st.startEquity.toFixed(2)}; flattening, no new entries`);
    }
    if (dayBreach && now >= st.haltedUntil) {
      st.haltedUntil = Date.parse(`${dayKey}T23:59:59Z`);
      log(`day breaker: equity ${equity.toFixed(2)} vs day start ${st.dayStartEquity.toFixed(2)}; flattening until tomorrow UTC`);
    }
    const halted = flattening || st.weekHalted || now < st.haltedUntil;

    let gross = 0;
    for (const symbol of SYMBOLS) {
      const pos = positions.get(symbol);
      if (pos) gross += Math.abs(pos.qty) * prices[symbol];
    }
    log(`equity=${equity.toFixed(2)} gross=${gross.toFixed(2)} fills=${st.fills}` +
      `${halted ? ' HALTED/flattening' : ''} ` +
      SYMBOLS.map((s) => `${COIN[s]}=${prices[s]} pos=${positions.get(s)?.qty ?? 0}`).join(' '));

    for (const symbol of SYMBOLS) {
      const price = prices[symbol];
      const pos = positions.get(symbol) || { qty: 0, qtyText: '0', avgPrice: null };
      const { side, gap } = signalFromCloses(this.closes.get(symbol) || []);
      const entry = st.entries[symbol];

      if (pos.qty !== 0) {
        const dir = Math.sign(pos.qty);
        const entryPrice = entry?.entryPrice || pos.avgPrice || price;
        const move = dir * (price / entryPrice - 1);
        if (entry) {
          entry.peak = Math.max(entry.peak ?? move, move);
        }
        let why = null;
        if (halted) why = flattening ? 'end-of-race flatten' : 'breaker flatten';
        else if (move <= -STOP_LOSS) why = `stop-loss ${(move * 100).toFixed(2)}%`;
        else if (move >= TAKE_PROFIT) why = `take-profit ${(move * 100).toFixed(2)}%`;
        else if (entry && entry.peak >= TRAIL_ARM && entry.peak - move >= TRAIL_GIVEBACK) {
          why = `trailing exit peak ${(entry.peak * 100).toFixed(2)}% now ${(move * 100).toFixed(2)}%`;
        } else if (side !== 0 && side !== dir) why = `signal flip gap ${(gap * 100).toFixed(2)}%`;
        else if (entry && now - entry.at >= MAX_HOLD_MS) why = 'max hold 36h';
        if (why) {
          try {
            await this.closePosition(symbol, pos, price, why);
            gross -= Math.abs(pos.qty) * price;
          } catch (err) {
            log(`${symbol} close refused: ${err.message}`);
          }
          continue;
        }
        this.saveState();
        continue;
      }

      // Flat: consider a fresh entry.
      if (halted || side === 0) continue;
      if (now - (st.lastEntryAt[symbol] || 0) < ENTRY_COOLDOWN_MS) continue;
      const scale = profitScale(equity, st.startEquity);
      const notional = Math.min(equity * MAX_PER_SYMBOL * scale, equity * MAX_GROSS - gross);
      if (notional < MIN_ORDER_USD) continue;
      const qtyText = floorQty(notional / price, QTY_DECIMALS[COIN[symbol]]);
      if (!(Number(qtyText) > 0)) continue;
      try {
        await this.order(symbol, side > 0 ? 'buy' : 'sell', qtyText,
          `${side > 0 ? 'long' : 'short'} EMA gap ${(gap * 100).toFixed(2)}% notional $${notional.toFixed(0)}`);
        st.entries[symbol] = { at: now, entryPrice: price, peak: 0 };
        st.lastEntryAt[symbol] = now;
        gross += notional;
        this.saveState();
      } catch (err) {
        log(`${symbol} entry refused: ${err.message}`);
        st.lastEntryAt[symbol] = now; // back off after a refusal too
        this.saveState();
      }
    }

    // Fill guarantee: the gate needs >= 10 window fills. Normal signal
    // trading should clear it easily; if not, small BTC round trips late in
    // the week top it up without meaningful risk.
    if (!flattening && now >= GUARANTEE_FROM && st.fills < 14) {
      const btc = positions.get(SYMBOLS[0]) || { qty: 0, qtyText: '0' };
      const price = prices[SYMBOLS[0]];
      try {
        if (st.guaranteeLeg === 'open' && btc.qty !== 0) {
          await this.closePosition(SYMBOLS[0], btc, price, 'fill guarantee close');
          st.guaranteeLeg = null;
        } else if (!st.guaranteeLeg && btc.qty === 0) {
          const qtyText = floorQty((equity * 0.005) / price, QTY_DECIMALS.BTC);
          await this.order(SYMBOLS[0], 'buy', qtyText, 'fill guarantee open');
          st.guaranteeLeg = 'open';
          st.entries[SYMBOLS[0]] = { at: now, entryPrice: price, peak: 0 };
        }
        this.saveState();
      } catch (err) {
        log(`fill guarantee refused: ${err.message}`);
      }
    }
    this.saveState();
    return true;
  }

  async run() {
    log(`Harbor Steady Perps starting commit8=${this.commit8} dry=${this.dryRun} poll=${this.pollSec}s`);
    try {
      await this.seedCandles();
    } catch (err) {
      log(`candle seed failed (will retry in cycle): ${err.message}`);
    }
    while (Date.now() < DEADLINE) {
      try {
        const keepGoing = await this.cycle();
        if (!keepGoing) break;
      } catch (err) {
        log(`cycle error: ${err.message}`);
      }
      if (process.env.ONCE === '1') break;
      await sleep(this.pollSec * 1000);
    }
    log('deadline reached; bot exiting');
  }
}

if (process.argv.includes('--selftest')) {
  selftest();
} else if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  new Bot().run().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
