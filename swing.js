/**
 * Swing mode: 4h entries on liquid USDT pairs, paper-only.
 *
 * Mirrors the walk-forward replay that produced the (modest) positive result:
 *   - decision taken once per completed 4h bar, on completed bars only
 *   - engine slots shifted up: 4h bars = entry tape, daily bars = trend/veto slots
 *   - gates: signal BUY/SHORT, confidence >= 45, opportunity >= 40, NN off, no session levels
 *   - 3% stop / 6% target (net PnL on invested), trailing ladder scaled by 6/3.5, 72h time exit
 *   - one position per symbol, shorts by default (longs lost money in both replays)
 * It never runs against a live-money broker.
 */
const { WATCHED_COINS } = require('./coins');

const SWING_SYMBOLS = [...new Set([
  // the 40 pairs the replays were run on (20 tuned-on, 20 untouched out-of-sample)
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT',
  'LTCUSDT', 'SUIUSDT', 'NEARUSDT', 'ATOMUSDT', 'UNIUSDT', 'AAVEUSDT', 'ARBUSDT', 'OPUSDT', 'INJUSDT', 'TRXUSDT',
  'BCHUSDT', 'ETCUSDT', 'XLMUSDT', 'ALGOUSDT', 'VETUSDT', 'HBARUSDT', 'FILUSDT', 'APTUSDT', 'SEIUSDT', 'CRVUSDT',
  'LDOUSDT', 'GALAUSDT', 'SANDUSDT', 'MANAUSDT', 'IMXUSDT', 'STXUSDT', 'RUNEUSDT', 'ENSUSDT', 'PEPEUSDT', 'SHIBUSDT'
])].filter(s => WATCHED_COINS.includes(s));

const H1 = 3600000;
const H4 = 4 * H1;
const D1 = 24 * H1;
const MIN_CONF = 45;
const MIN_OPP = 40;
const ENTRY_FRESH_MS = 20 * 60 * 1000; // only enter within 20 min of the bar close, like the replay (entry at close)

function aggregate(candles, periodMs) {
  const out = [];
  let cur = null;
  for (const c of candles) {
    const t = Math.floor(c.time / periodMs) * periodMs;
    if (!cur || cur.time !== t) {
      if (cur) out.push(cur);
      cur = { time: t, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume || 0 };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume || 0;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function completedOnly(bars, periodMs, now) {
  return bars.filter(b => b.time + periodMs <= now);
}

class SwingScanner {
  /**
   * deps: { ai, broker, getSettings, fetchKlines(symbol, interval, limit), isActive(), isOnline(), isPaper(),
   *         tradeOptions() }
   */
  constructor(deps) {
    this.d = deps;
    this.lastBar = {};            // symbol -> last evaluated 4h bar open time
    this.lastScanAt = null;
    this.lastScanSummary = null;
    this.timer = null;
    this.running = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(e => console.error('[SWING] tick error:', e.message)), 60 * 1000);
    setTimeout(() => this.tick().catch(e => console.error('[SWING] tick error:', e.message)), 20 * 1000);
    console.log(`[SWING] scanner armed for ${SWING_SYMBOLS.length} pairs (4h bars, paper only)`);
  }

  swingPositions() {
    return this.d.broker.positions.filter(p => p.mode === 'SWING');
  }

  async tick() {
    const s = this.d.getSettings();
    this.lastTickAt = new Date().toISOString();          // heartbeat: the loop itself is alive
    // watchdog: a hung fetch must never freeze the scanner forever
    if (this.running && Date.now() - this.runningSince > 5 * 60 * 1000) {
      console.error('[SWING] watchdog: previous scan hung >5min, resetting');
      this.running = false;
    }
    if (this.running || s.swingEnabled === false) return;
    if (!this.d.isPaper()) return;                       // never swing with real money
    if (!this.d.isActive() || !this.d.isOnline() || this.d.broker.circuitBroken) return;

    const now = Date.now();
    const barOpen = Math.floor(now / H4) * H4 - H4;      // last fully completed 4h bar
    const barClose = barOpen + H4;
    const due = SWING_SYMBOLS.filter(sym => this.lastBar[sym] !== barOpen);
    if (!due.length) return;

    this.running = true;
    this.runningSince = Date.now();
    const summary = { barOpen: new Date(barOpen).toISOString(), checked: 0, signals: 0, opened: 0, blocked: {}, errors: 0 };
    try {
      const fresh = now - barClose <= ENTRY_FRESH_MS;
      const candidates = [];
      for (let i = 0; i < due.length; i += 6) {
        const batch = due.slice(i, i + 6);
        await Promise.all(batch.map(async (sym) => {
          try {
            const raw = await Promise.race([
              this.d.fetchKlines(sym, '1h', 1000),
              new Promise((_, rej) => setTimeout(() => rej(new Error('kline timeout')), 20000))
            ]);
            if (!raw || raw.length < 500) { summary.errors++; return; }   // retry next tick
            this.lastBar[sym] = barOpen;
            summary.checked++;
            const price = raw[raw.length - 1].close;
            const h1 = completedOnly(raw, H1, now);
            const c4 = completedOnly(aggregate(h1, H4), H4, now);
            const c1d = completedOnly(aggregate(h1, D1), D1, now);
            if (c4.length < 120 || c1d.length < 35) { summary.blocked.history = (summary.blocked.history || 0) + 1; return; }
            if (c4[c4.length - 1].time !== barOpen) { summary.blocked.stale_data = (summary.blocked.stale_data || 0) + 1; return; }
            const a = this.d.ai.analyzeMultiTimeframe(
              c4.slice(-300), c4.slice(-80), c1d.slice(-50), c1d.slice(-50),
              '5m_15m_1h', c1d.slice(-5),
              { smcEnabled: true, usePDHPDL: true, useSessionLevels: false, useNeuralNet: false, symbol: sym, candles15m: c1d.slice(-80) }
            );
            if (!a || (a.signal !== 'BUY' && a.signal !== 'SHORT')) return;
            if (a.confidence < MIN_CONF || a.opportunityScore < MIN_OPP) { summary.blocked.score = (summary.blocked.score || 0) + 1; return; }
            summary.signals++;
            a.symbol = sym;
            candidates.push({ sym, price, a, side: a.signal === 'SHORT' ? 'SHORT' : 'LONG' });
          } catch (err) {
            summary.errors++;
          }
        }));
      }

      candidates.sort((x, y) => (y.a.opportunityScore || 0) - (x.a.opportunityScore || 0));
      for (const c of candidates) {
        const why = this.entryBlock(c, s, fresh);
        if (why) { summary.blocked[why] = (summary.blocked[why] || 0) + 1; continue; }
        const o = {
          ...this.d.tradeOptions(),
          swing: true,
          swingMaxHoldHours: Number(s.swingMaxHoldHours) || 72,
          allocationPercent: Number(s.swingAllocationPercent) || 0.08,
          slMode: 'POSITION',
          positionStopPercent: Number(s.swingStopPercent) || 3,
          positionTpPercent: Number(s.swingTpPercent) || 6
        };
        const r = await this.d.broker.openPosition(c.sym, c.price, c.a, c.side, o);
        if (r && r.success) {
          summary.opened++;
          console.log(`[SWING] ENTER ${c.side} ${c.sym} @ ${c.price} | conf ${c.a.confidence} opp ${c.a.opportunityScore} | ${String(c.a.reasons || '').slice(0, 90)}`);
        } else if (r) {
          summary.blocked[r.reason || 'rejected'] = (summary.blocked[r.reason || 'rejected'] || 0) + 1;
        }
      }
    } finally {
      this.running = false;
      this.lastScanAt = new Date().toISOString();
      this.lastScanSummary = summary;
      console.log(`[SWING] 4h bar ${summary.barOpen}: checked ${summary.checked}, signals ${summary.signals}, opened ${summary.opened}, blocked ${JSON.stringify(summary.blocked)}, errors ${summary.errors}`);
    }
  }

  entryBlock(c, s, fresh) {
    if (!fresh) return 'late_bar';
    if (c.side === 'LONG' && s.swingAllowLongs !== true) return 'longs_off';
    const open = this.swingPositions();
    const maxPos = Math.max(1, Number(s.swingMaxPositions) || 4);
    if (open.length >= maxPos) return 'max_positions';
    if (open.filter(p => p.side === c.side).length >= Math.max(1, Math.ceil(maxPos * 0.75))) return 'same_side_cap';
    if (this.d.broker.positions.some(p => p.symbol === c.sym)) return 'already_in';
    return null;
  }

  status() {
    const s = this.d.getSettings();
    const open = this.swingPositions();
    const closed = (this.d.broker.tradeHistory || []).filter(t => t.mode === 'SWING');
    const wins = closed.filter(t => t.netProfit > 0).length;
    const avg = closed.length ? closed.reduce((a, t) => a + (t.profitPercent || 0), 0) / closed.length : 0;
    return {
      enabled: s.swingEnabled !== false,
      paperOnly: true,
      pairs: SWING_SYMBOLS.length,
      allowLongs: s.swingAllowLongs === true,
      open: open.map(p => ({ symbol: p.symbol, side: p.side, entryPrice: p.entryPrice, pnlPct: p.unrealizedPnLPercent ?? null, since: p.entryTime })),
      closed: { n: closed.length, winRate: closed.length ? wins / closed.length : 0, avgPnlPct: avg, netUSD: closed.reduce((a, t) => a + (t.netProfit || 0), 0) },
      replayBenchmark: { note: '4h replay, 20 unseen coins, 2y: 49% win, +0.36%/trade net; shorts +0.53%, longs -0.42%' },
      recent: closed.slice(0, 50).map(t => ({ exitTime: t.exitTime, symbol: t.symbol, side: t.side, entryPrice: t.entryPrice, exitPrice: t.exitPrice, netProfit: t.netProfit, exitReason: t.exitReason })),
      lastScanAt: this.lastScanAt,
      lastTickAt: this.lastTickAt || null,
      lastScan: this.lastScanSummary
    };
  }
}

module.exports = { SwingScanner, SWING_SYMBOLS };
