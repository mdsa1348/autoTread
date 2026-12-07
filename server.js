const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { AIBrain } = require('./ai_engine');
const { PaperBroker } = require('./paper_broker');
const { LiveBroker } = require('./live_broker');
const exchange = require('./exchange');
const exchangeCcxt = require('./exchange_ccxt');   // multi-exchange via CCXT
const newsFeed = require('./news_feed');            // live news + sentiment feed
const { runBacktest, summarize, aggregate } = require('./backtest');
const { metaFilter } = require('./meta_filter');
const { SwingScanner } = require('./swing');

const app = express();
const server = http.createServer(app);
const { DATA_FILE, DATA_BACKUP_FILE, MINUTE_LOG_FILE, ARCHIVE_DIR, LARGE_DATA_DIR } = require('./paths');
const { FiveMinBook } = require('./five_min_forecast');
const marketContext = require('./market_context');
const {
  MinuteBook,
  slimClosedForDisk,
  slimOpenForDisk,
  buildEntrySight,
  MIN_ATR_PCT
} = require('./analysis_log');
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    mode: exchange.TRADING_MODE,
    uptimeSec: Math.round(process.uptime())
  });
});

const { WATCHED_COINS } = require('./coins');

const DEFAULT_SETTINGS = {
  sizingMode: 'PERCENT',
  allocationPercent: 0.08,
  fixedTradeAmountUSD: 200,
  riskMode: 'PERCENT',
  maxRiskPerTradePercent: 0.01,
  fixedRiskUSD: 10,
  maxPositions: 8,
  minConfidence: 65,
  minOpportunityScore: 68,
  slMultiplier: 1.8,
  tpMultiplier: 2.6,
  slMode: 'POSITION',
  positionStopPercent: 1.5,
  positionTpPercent: 3.5,
  mtfStrictness: '5m_15m_1h',
  chopCooldownMins: 10,
  slCooldownMins: 30,
  stopAndReverse: false,
  usePDHPDL: true,
  useSessionLevels: true,
  smcEnabled: true,
  qualityMode: true,
  tradeLiquidHoursOnly: false,
  maxSameDirection: 4,
  maxDailyLossPercent: 3,
  metaEnabled: true,      // trade-win filter gate (only blocks once a model passed holdout validation)
  metaThreshold: 0,       // 0 = use the validated threshold; 35-80 = manual win-probability cut-off (%)
  // Swing mode (4h entries, paper only). Intraday 5m entries showed no edge before fees, so they are off by default.
  intradayEnabled: false,
  swingEnabled: true,
  swingAllowLongs: false,
  swingMaxPositions: 4,
  swingAllocationPercent: 0.08,
  swingStopPercent: 3,
  swingTpPercent: 6,
  swingMaxHoldHours: 72
};

const cooldownMap = {};
const mtfKlinesCache = {};
const pendingFlips = {};
const klineStore1m = {};

function tryParseJsonFile(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Error loading ${path.basename(file)}:`, e.message);
    return null;
  }
}

function quarantineCorrupt(file) {
  if (!file || !fs.existsSync(file)) return;
  // Always quarantine to D:\AutoTread_data\archive (or LARGE_DATA_DIR/archive)
  // so corrupt files never pile up on C drive.
  if (!fs.existsSync(ARCHIVE_DIR)) fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const basename = path.basename(file).replace(/\.json$/i, `.corrupt-${Date.now()}.json`);
  const dest = path.join(ARCHIVE_DIR, basename);
  try {
    fs.copyFileSync(file, dest);
    console.error(`[BOOT] Quarantined unreadable ${path.basename(file)} → archive/${basename}`);
  } catch (e) {
    console.error('[BOOT] Could not quarantine corrupt store:', e.message);
  }
}

function restoreHistoryIfEmpty(saved, backup) {
  const liveHist = saved?.broker?.tradeHistory || [];
  const bakHist = backup?.broker?.tradeHistory || [];
  if (liveHist.length || !bakHist.length) return saved;
  if (saved?.ai?.totalTradesLearned) return saved;

  const next = {
    ...saved,
    broker: { ...(saved.broker || {}) },
    ai: backup.ai ? { ...backup.ai } : (saved.ai || null)
  };
  next.broker.tradeHistory = bakHist;
  next.broker.tradeCounter = Math.max(next.broker.tradeCounter || 0, backup.broker?.tradeCounter || 0);
  next.broker.totalFeesPaid = (next.broker.totalFeesPaid || 0) + (backup.broker?.totalFeesPaid || 0);
  console.log(`[BOOT] Restored ${bakHist.length} closed trades from ${path.basename(DATA_BACKUP_FILE)}`);
  return next;
}

let savedState = { ai: null, broker: null, settings: null };
if (fs.existsSync(DATA_FILE)) {
  const parsed = tryParseJsonFile(DATA_FILE);
  if (parsed) {
    savedState = parsed;
  } else {
    quarantineCorrupt(DATA_FILE);
    savedState = tryParseJsonFile(DATA_FILE + '.tmp')
      || tryParseJsonFile(DATA_BACKUP_FILE)
      || savedState;
    if (savedState && savedState.broker) {
      console.log(`[BOOT] Loaded store from fallback (${(savedState.broker.tradeHistory || []).length} closed trades)`);
    }
  }
}
savedState = restoreHistoryIfEmpty(savedState, tryParseJsonFile(DATA_BACKUP_FILE));

function applyQualityCaps(s) {
  const next = { ...s };
  if (next.qualityMode === false) {
    next.maxPositions = Math.min(25, Math.max(1, Number(next.maxPositions) || 25));
    return next;
  }
  next.allocationPercent = Math.min(0.12, Math.max(0.02, Number(next.allocationPercent) || 0.08));
  next.maxRiskPerTradePercent = Math.min(0.02, Math.max(0.005, Number(next.maxRiskPerTradePercent) || 0.01));
  next.maxPositions = Math.min(10, Math.max(1, Number(next.maxPositions) || 8));
  next.maxSameDirection = Math.min(5, Math.max(1, Number(next.maxSameDirection) || 4));
  next.stopAndReverse = false;
  next.minConfidence = Math.min(Math.max(Number(next.minConfidence) || 65, 60), 85);
  next.minOpportunityScore = Math.min(Math.max(Number(next.minOpportunityScore) || 68, 62), 90);
  next.chopCooldownMins = Math.min(Math.max(Number(next.chopCooldownMins) || 10, 5), 30);
  next.slCooldownMins = Math.min(Math.max(Number(next.slCooldownMins) || 30, 15), 120);
  next.slMode = 'POSITION';
  next.positionStopPercent = Math.min(Math.max(Number(next.positionStopPercent) || 1.5, 1.0), 3.0);
  next.positionTpPercent = Math.min(Math.max(Number(next.positionTpPercent) || 3.5, 2.0), 6.0);
  if (!next.mtfStrictness || next.mtfStrictness === 'any') next.mtfStrictness = '5m_15m_1h';
  return next;
}

let settings = applyQualityCaps({ ...DEFAULT_SETTINGS, ...(savedState.settings || {}) });
if (settings.qualityMode === undefined) settings.qualityMode = true;
if (settings.tradeLiquidHoursOnly === undefined) settings.tradeLiquidHoursOnly = false;
if (settings.maxSameDirection === undefined) settings.maxSameDirection = 4;
if (settings.maxDailyLossPercent === undefined) settings.maxDailyLossPercent = 3;
if (settings.positionStopPercent === undefined) settings.positionStopPercent = 1.5;
if (settings.positionTpPercent === undefined) settings.positionTpPercent = 3.5;
settings.slMode = 'POSITION';
settings = applyQualityCaps(settings);
const ai = new AIBrain(savedState.ai);

if (exchange.TRADING_MODE === 'live') {
  exchange.assertLiveConfig();
}

const broker = exchange.TRADING_MODE === 'live'
  ? new LiveBroker(savedState.broker)
  : new PaperBroker(10000, 0.0005, savedState.broker);
if (!broker.live) broker.maxDailyLossPercent = settings.maxDailyLossPercent;

const marketCache = {};
const minuteBook = new MinuteBook();
minuteBook.load(MINUTE_LOG_FILE);
const fiveMinBook = new FiveMinBook(savedState.fiveMin || null);
let isBotActive = exchange.TRADING_MODE !== 'live';
let pausedByCircuit = false;
let tickInFlight = false;
let tickStartTime = 0;
let posTickInFlight = false;
let lastScanSkipLog = 0;
let klineSocket = null;
let lastBacktest = null;
let backtestRunning = false;
let netOnline = true;
let lastBackupTime = 0;

function persistState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const disk = tryParseJsonFile(DATA_FILE);
      if (!disk) {
        quarantineCorrupt(DATA_FILE);
      } else {
        const memHist = (broker.tradeHistory || []).length;
        const diskHist = (disk.broker?.tradeHistory || []).length;
        if (memHist === 0 && diskHist > 0) {
          console.error(`[SAVE] Refusing to overwrite ${diskHist} saved trades with an empty book`);
          return;
        }
      }
    }
    const brokerState = broker.exportState();
    brokerState.positions = (brokerState.positions || []).map(slimOpenForDisk);
    brokerState.tradeHistory = (brokerState.tradeHistory || []).map(slimClosedForDisk);
    const payload = JSON.stringify({
      ai: ai.exportState(),
      broker: brokerState,
      settings,
      fiveMin: fiveMinBook.exportState(),
      updatedAt: new Date().toISOString()
    });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.copyFileSync(tmp, DATA_FILE);
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }

    // Keep rolling backup fresh so fallbacks are never weeks old
    if (DATA_BACKUP_FILE && (!lastBackupTime || Date.now() - lastBackupTime > 600000)) {
      try {
        fs.copyFileSync(DATA_FILE, DATA_BACKUP_FILE);
        lastBackupTime = Date.now();
      } catch (e) { /* ignore */ }
    }

    try { minuteBook.persist(MINUTE_LOG_FILE); } catch (e) { console.error('Minute-log save error:', e.message); }
  } catch (err) {
    console.error('Auto-save error:', err.message);
  }
}

setInterval(persistState, 30000);

function requireControl(req, res, next) {
  if (exchange.TRADING_MODE !== 'live') return next();
  const got = req.headers['x-control-token'] || req.body?.controlToken || req.query.controlToken;
  if (!got || got !== exchange.CONTROL_TOKEN) {
    return res.status(401).json({ success: false, error: 'Invalid or missing control token' });
  }
  next();
}

function upsert1m(symbol, bar) {
  if (!klineStore1m[symbol]) klineStore1m[symbol] = [];
  const arr = klineStore1m[symbol];
  const last = arr[arr.length - 1];
  if (last && last.time === bar.time) {
    arr[arr.length - 1] = { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume };
  } else if (!last || bar.time > last.time) {
    arr.push({ time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume });
    const cutoff = Date.now() - 30 * 60 * 60 * 1000;
    while (arr.length > 1800 || (arr[0] && arr[0].time < cutoff)) arr.shift();
  }
}

async function fetchBinanceKlines(symbol, interval = '1m', limit = 60) {
  const cacheKey = `${symbol}_${interval}`;
  const cached = mtfKlinesCache[cacheKey];
  const now = Date.now();
  const cacheTTL = interval === '1m' ? 0
    : interval === '5m'  ? 60000
    : interval === '1h'  ? 300000
    : interval === '4h'  ? 600000
    : interval === '1d'  ? 1800000 : 0;

  // Stagger expiration per symbol so all 57 coins don't expire on the same millisecond
  const jitter = (symbol.charCodeAt(0) * 1000) % 30000;
  if (cached && (now - cached.timestamp) < (cacheTTL + jitter)) return cached.data;

  try {
    const parsed = await exchange.fetchKlines(symbol, interval, limit);
    if (cacheTTL > 0) mtfKlinesCache[cacheKey] = { timestamp: now, data: parsed };
    return parsed;
  } catch (e) {
    // Cooldown on error: do not retry this coin/interval for at least 60s
    if (cacheTTL > 0) {
      mtfKlinesCache[cacheKey] = {
        timestamp: now - cacheTTL + 60000,
        data: cached ? cached.data : null
      };
    }
    return cached ? cached.data : null;
  }
}

async function backfill1mHistory() {
  const start = Date.now() - 26 * 60 * 60 * 1000;
  console.log('[BOOT] Backfilling 26h of 1m candles for session/VWAP/ORB/IB...');
  console.log(`[BOOT] Watchlist: ${WATCHED_COINS.length} USDT pairs`);
  for (let i = 0; i < WATCHED_COINS.length; i += 6) {
    const batch = WATCHED_COINS.slice(i, i + 6);
    await Promise.all(batch.map(async (symbol) => {
      try {
        const bars = await exchange.fetchKlinesSince(symbol, '1m', start);
        klineStore1m[symbol] = bars;
        console.log(`[BOOT] ${symbol} 1m bars: ${bars.length}`);
      } catch (err) {
        console.error(`[BOOT] ${symbol} 1m backfill failed:`, err.message);
        klineStore1m[symbol] = [];
      }
    }));
  }
}

function startKlineSocket() {
  klineSocket = new exchange.KlineSocket(WATCHED_COINS, (symbol, bar) => {
    upsert1m(symbol, bar);
    if (marketCache[symbol]) {
      marketCache[symbol].price = bar.close;
      marketCache[symbol].priceUpdatedAt = new Date().toISOString();
      if (bar.closed && marketCache[symbol].analysis) {
        minuteBook.record(symbol, bar.close, marketCache[symbol].analysis, {
          t: new Date(bar.time || Date.now()).toISOString()
        });
      }
    }
  });
  klineSocket.start();
}

function tradeOptionsFromSettings() {
  return {
    sizingMode: settings.sizingMode || 'PERCENT',
    allocationPercent: settings.allocationPercent,
    fixedTradeAmountUSD: settings.fixedTradeAmountUSD || 10.0,
    riskMode: settings.riskMode || 'PERCENT',
    maxRiskPerTradePercent: settings.maxRiskPerTradePercent || 0.02,
    fixedRiskUSD: settings.fixedRiskUSD || 1.0,
    slMultiplier: settings.slMultiplier,
    tpMultiplier: settings.tpMultiplier,
    slMode: settings.slMode || 'POSITION',
    positionStopPercent: settings.positionStopPercent || 1.2,
    positionTpPercent: settings.positionTpPercent || 3.0
  };
}

function featureFlagsFromSettings() {
  return {
    smcEnabled: settings.smcEnabled !== false,
    useSessionLevels: settings.useSessionLevels !== false,
    usePDHPDL: settings.usePDHPDL !== false,
    useNeuralNet: true
  };
}

function isLiquidSession() {
  if (settings.tradeLiquidHoursOnly === false) return true;
  const hour = new Date().getUTCHours();
  return hour >= 7 && hour < 22;
}

function entriesPausedReason() {
  if (!isBotActive) return 'Bot is paused — no new entries';
  if (broker.circuitBroken) return broker.circuitReason || 'Circuit breaker';
  if (settings.qualityMode !== false && settings.tradeLiquidHoursOnly !== false && !isLiquidSession()) {
    const utc = new Date().getUTCHours();
    return `No new trades until 07:00 UTC (London/NY hours). Now ${String(utc).padStart(2, '0')}:xx UTC. Open positions still managed.`;
  }
  return null;
}

function slimClosedTrade(t) {
  return {
    id: t.id,
    symbol: t.symbol,
    side: t.side,
    entryTime: t.entryTime,
    exitTime: t.exitTime,
    entryPrice: t.entryPrice,
    exitPrice: t.exitPrice,
    investedUSDT: t.investedUSDT,
    quantity: t.quantity,
    entryFee: t.entryFee,
    exitFee: t.exitFee,
    totalFees: t.totalFees,
    netProfit: t.netProfit,
    profitPercent: t.profitPercent,
    exitReason: t.exitReason,
    breakDown: t.breakDown || t.exitReason || null,
    slPnlPercent: t.slPnlPercent,
    tpPnlPercent: t.tpPnlPercent,
    entrySight: t.entrySight || null,
    whoAgreed: t.whoAgreed || (t.entrySight && t.entrySight.confirms && t.entrySight.confirms.join('+')) || (t.entrySight && t.entrySight.summary) || null
  };
}

function allClosedTrades() {
  return (broker.tradeHistory || []).map(slimClosedTrade);
}

function getDailyStats() {
  const history = broker.tradeHistory || [];
  const byDay = {};
  for (const t of history) {
    const day = (t.exitTime || t.entryTime || '').slice(0, 10);
    if (!day) continue;
    if (!byDay[day]) {
      byDay[day] = { day, count: 0, wins: 0, losses: 0, netProfit: 0, fees: 0, invested: 0 };
    }
    const d = byDay[day];
    d.count++;
    if (Number(t.netProfit) > 0) d.wins++;
    else d.losses++;
    d.netProfit += (Number(t.netProfit) || 0);
    d.fees += (Number(t.totalFees) || 0);
    d.invested += (Number(t.investedUSDT) || 0);
  }
  const days = Object.values(byDay).sort((a, b) => b.day.localeCompare(a.day));
  for (const d of days) {
    d.winRate = d.count ? Math.round((d.wins / d.count) * 100) : 0;
    d.netProfit = Number(d.netProfit.toFixed(2));
    d.fees = Number(d.fees.toFixed(2));
  }
  return days;
}

function qualityBlock(analysis, side) {
  if (settings.qualityMode === false) return null;
  if (!isLiquidSession()) return 'Outside London/NY hours';
  const dir = side === 'SHORT' ? 'SHORT' : 'LONG';
  const maxSame = Math.min(effectiveMaxPositions(), Number(settings.maxSameDirection) || 4);
  if (broker.positions.filter(p => p.side === dir).length >= maxSame) {
    return `Max ${maxSame} ${dir} book`;
  }
  const px = analysis.currentPrice || 0;
  const atr = analysis.atr || 0;
  if (px > 0 && atr / px < MIN_ATR_PCT) {
    return `ATR too small vs fees (need ~${(MIN_ATR_PCT * 100).toFixed(2)}%)`;
  }
  const m5 = analysis.mtf && analysis.mtf['5m'];
  const m15 = analysis.mtf && analysis.mtf['15m'];
  const h1 = analysis.mtf && analysis.mtf['1h'];
  const h4 = analysis.mtf && analysis.mtf['4h'];

  // Trend-alignment enforcement: never short against 15m/1h/4h bull trend, never long against 15m/1h/4h bear trend
  if (dir === 'SHORT') {
    if (h4 === 'BULLISH') return '4h Bullish — cannot short against macro uptrend';
    if (m15 === 'BULLISH' || h1 === 'BULLISH') return '15m/1h Bullish — cannot short against higher timeframe';
    if (m5 === 'BULLISH') return '5m is Bullish — cannot short against momentum';
  } else if (dir === 'LONG') {
    if (h4 === 'BEARISH') return '4h Bearish — cannot long against macro downtrend';
    if (m15 === 'BEARISH' || h1 === 'BEARISH') return '15m/1h Bearish — cannot long against higher timeframe';
    if (m5 === 'BEARISH') return '5m is Bearish — cannot long against momentum';
  }

  // Momentum exhaustion guard: NEVER buy overbought peaks or short oversold bottoms!
  const rsi = analysis.rsi;
  if (typeof rsi === 'number') {
    if (dir === 'LONG' && rsi >= 62) {
      return `RSI Overbought (${rsi.toFixed(1)}) — wait for pullback, avoid buying peak`;
    }
    if (dir === 'SHORT' && rsi <= 38) {
      return `RSI Oversold (${rsi.toFixed(1)}) — wait for relief bounce, avoid shorting bottom`;
    }
  }

  // Bollinger Band overextension guard
  if (analysis.bb && px > 0) {
    if (dir === 'LONG' && px >= analysis.bb.upper * 1.001) {
      return 'Price extended at/above Upper Bollinger Band';
    }
    if (dir === 'SHORT' && px <= analysis.bb.lower * 0.999) {
      return 'Price extended at/below Lower Bollinger Band';
    }
  }

  const f5 = analysis.fiveMin;
  if (f5 && (f5.accuracy || 0) >= 0.53 && f5.side && f5.side !== 'HOLD' && f5.side !== dir) {
    return `5m forecast is ${f5.side}, not ${dir}`;
  }

  // Macro market alignment: alts follow BTC. Never short alts when BTC is bullish/neutral, never long alts when BTC is dumping
  const btc = analysis.marketContext?.btcRegime || marketContext.cache.btcRegime;
  const sym = analysis.symbol || null;
  if (sym && sym !== 'BTCUSDT' && btc) {
    if (dir === 'LONG' && btc.side === 'SHORT') return 'BTC dumping — skip alt long';
    if (dir === 'SHORT' && btc.side !== 'SHORT') return 'BTC not in dump regime — alt shorts blocked';
  }

  analysis.entrySight = buildEntrySight(analysis, dir);
  if ((analysis.entrySight.confirmHits || 0) < 2) {
    const who = analysis.entrySight.confirms && analysis.entrySight.confirms.length
      ? analysis.entrySight.confirms.join('+')
      : 'none';
    return `Not confident (${who} — need 2 confirms)`;
  }
  if (!analysis.entrySight.hasStructure) {
    const who = (analysis.entrySight.confirms || []).join('+') || 'none';
    return `Weak structure (${who} — need SMC/RL/5mF/FUND/BTC)`;
  }
  return null;
}

function effectiveMaxPositions() {
  return Math.min(8, Math.max(1, Number(settings.maxPositions) || 6));
}

function effectiveThresholds() {
  const conf = Math.max(30, Math.min(90, Number(settings.minConfidence) || 65));
  const opp = Math.max(30, Math.min(90, Number(settings.minOpportunityScore) || 68));
  if (settings.qualityMode === false) {
    return { minConfidence: conf, minOpportunity: opp };
  }
  return {
    minConfidence: Math.max(conf, 65),
    minOpportunity: Math.max(opp, 68)
  };
}

async function executeStopAndReverse(closedTrade, symbol, currentPrice, analysis, options) {
  if (!settings.stopAndReverse) return;
  if (!isBotActive) return;
  if (broker.circuitBroken) return;
  if (broker.positions.length >= effectiveMaxPositions()) return;

  const wasLong = closedTrade.side === 'LONG';
  const wasShort = closedTrade.side === 'SHORT';
  const wasHardStop = closedTrade.exitReason === 'Stop-Loss Hit';
  if (!wasHardStop) return;

  const smc = settings.smcEnabled !== false ? analysis.smcStructure : null;
  const shouldFlipToShort = wasLong && smc?.lastCHoCH?.type === 'BEARISH_CHOCH';
  const shouldFlipToLong = wasShort && smc?.lastCHoCH?.type === 'BULLISH_CHOCH';

  if (shouldFlipToShort) {
    const blocked = qualityBlock(analysis, 'SHORT');
    if (blocked) {
      console.log(`[SAR] ${symbol} flip to SHORT skipped: ${blocked}`);
      return;
    }
    console.log(`[SAR] ${symbol} LONG stopped → SHORT @ ${currentPrice}`);
    const result = await broker.openPosition(symbol, currentPrice, { ...analysis, reasons: `SAR Flip: LONG→SHORT | ${analysis.reasons}` }, 'SHORT', options);
    if (result.success) pendingFlips[symbol] = { from: 'LONG', to: 'SHORT', price: currentPrice, time: Date.now() };
  } else if (shouldFlipToLong) {
    const blocked = qualityBlock(analysis, 'LONG');
    if (blocked) {
      console.log(`[SAR] ${symbol} flip to LONG skipped: ${blocked}`);
      return;
    }
    console.log(`[SAR] ${symbol} SHORT stopped → LONG @ ${currentPrice}`);
    const result = await broker.openPosition(symbol, currentPrice, { ...analysis, reasons: `SAR Flip: SHORT→LONG | ${analysis.reasons}` }, 'LONG', options);
    if (result.success) pendingFlips[symbol] = { from: 'SHORT', to: 'LONG', price: currentPrice, time: Date.now() };
  }
}

async function handleClosedTrades(closedTrades, symbol, currentPrice, analysis, options) {
  for (const closed of closedTrades) {
    if (closed.netProfit < 0) {
      cooldownMap[symbol] = Date.now() + (settings.slCooldownMins * 60 * 1000);
      console.log(`[COOLDOWN] ${symbol} losing exit. ${settings.slCooldownMins}m cooldown.`);
    }
    if (analysis && closed.exitReason === 'Stop-Loss Hit') {
      await executeStopAndReverse(closed, symbol, currentPrice, analysis, options);
    }
  }
}

async function manageOpenPositions() {
  if (posTickInFlight) return;
  posTickInFlight = true;
  try {
    const options = tradeOptionsFromSettings();
    const snapshot = [...broker.positions];
    for (const pos of snapshot) {
      const bars = klineStore1m[pos.symbol];
      if (!bars || bars.length === 0) continue;
      const currentPrice = bars[bars.length - 1].close;
      const analysis = marketCache[pos.symbol]?.analysis || pos.analysis || null;
      const snap = analysis
        ? minuteBook.record(pos.symbol, currentPrice, analysis, { t: new Date().toISOString() })
        : null;
      const closedTrades = await broker.updatePositionsWithPrice(pos.symbol, currentPrice, ai, {
        snapshot: snap,
        exitAnalysis: analysis
      });
      await handleClosedTrades(closedTrades, pos.symbol, currentPrice, analysis, options);
    }
  } catch (err) {
    console.error('[POS] error:', err.message);
  } finally {
    posTickInFlight = false;
  }
}

async function marketTradingTick() {
  const now = Date.now();
  const currentPrices = {};
  const flags = featureFlagsFromSettings();
  const options = tradeOptionsFromSettings();
  const skip = { hold: 0, chop: 0, cooldown: 0, mtf: 0, score: 0, quality: {} };
  const batchSize = 8;
  const candidates = [];

  // Free context APIs — BTC regime + funding / L-S / Fear&Greed (trainable votes)
  try {
    const btcBars = klineStore1m.BTCUSDT || [];
    const btcCloses = btcBars.map(b => b.close);
    const focus = [
      ...broker.positions.map(p => p.symbol),
      ...WATCHED_COINS.slice(0, 8)
    ];
    await marketContext.refreshContext({ symbols: focus, btcCloses });
  } catch (e) {
    /* non-fatal */
  }

  // Live news / sentiment / trending / GitHub signals
  try {
    await newsFeed.refreshNews();
  } catch (e) {
    /* non-fatal — stale cache kept */
  }

  // Check day rollover and auto-resume if paused by daily circuit breaker
  if (typeof broker.rollDayIfNeeded === 'function') {
    const roll = broker.rollDayIfNeeded(broker.balance);
    if (roll && roll.rolled) {
      console.log(`[DAY] UTC day rolled to ${roll.today}. Day realized PnL reset to 0.`);
      if (pausedByCircuit) {
        isBotActive = true;
        pausedByCircuit = false;
        console.log(`[RISK] Auto-resumed AI bot for new trading day ${roll.today}.`);
        persistState();
      }
    }
  }

  for (let i = 0; i < WATCHED_COINS.length; i += batchSize) {
    const batch = WATCHED_COINS.slice(i, i + batchSize);

    await Promise.all(batch.map(async (symbol) => {
      if (broker.circuitBroken) return;

      const cooldownExpiry = cooldownMap[symbol] || 0;
      const isCooldown = cooldownExpiry > now;
      const cooldownRemainingSeconds = isCooldown ? Math.ceil((cooldownExpiry - now) / 1000) : 0;

      let candles1m = klineStore1m[symbol] || [];
      if (candles1m.length < 80) {
        const rest1m = await fetchBinanceKlines(symbol, '1m', 1000);
        if (rest1m && rest1m.length) {
          klineStore1m[symbol] = rest1m;
          candles1m = rest1m;
        }
      }
      if (!candles1m || candles1m.length === 0) return;

      const currentPrice = candles1m[candles1m.length - 1].close;
      currentPrices[symbol] = currentPrice;

      const candles1mExec = candles1m.slice(-300);
      const candles5m = aggregate(candles1m, 5 * 60 * 1000).slice(-80);
      const candles15m = aggregate(candles1m, 15 * 60 * 1000).slice(-80);
      const agg1h = aggregate(candles1m, 60 * 60 * 1000).slice(-50);
      const [candles1h, candles4h, candlesDaily] = await Promise.all([
        (agg1h.length >= 20) ? Promise.resolve(agg1h) : fetchBinanceKlines(symbol, '1h', 50),
        fetchBinanceKlines(symbol, '4h', 50),
        flags.usePDHPDL ? fetchBinanceKlines(symbol, '1d', 5) : Promise.resolve(null)
      ]);

      const analysis = ai.analyzeMultiTimeframe(
        candles1mExec, candles5m, candles1h, candles4h,
        settings.mtfStrictness,
        candlesDaily,
        { ...flags, symbol, candles15m }
      );
      analysis.symbol = symbol;
      marketContext.attachContext(analysis, symbol);  // FUND, LSR, FNG, BTC votes
      newsFeed.attachNewsContext(analysis, symbol);   // NEWS vote (CryptoPanic + trending + FNG trend)
      const fiveMin = fiveMinBook.observe(symbol, currentPrice, analysis);
      if (analysis.signal === 'BUY' || analysis.signal === 'SHORT') {
        analysis.entrySight = buildEntrySight(analysis, analysis.signal === 'SHORT' ? 'SHORT' : 'LONG');
      }
      if (fiveMin.resolved && !fiveMin.resolved.skipped) {
        const skill = fiveMinBook.accuracy();
        // Do not train 5mF weight up while skill is below coin-flip
        if (skill >= 0.52 || !fiveMin.resolved.hit) {
          const bump = fiveMin.resolved.hit ? 0.04 : -0.05;
          const cur = Number(ai.confirmWeights['5mF'] ?? 1);
          ai.confirmWeights['5mF'] = Math.max(0.3, Math.min(2.5, cur + bump));
        }
        if (skill < 0.5) {
          const cur = Number(ai.confirmWeights['5mF'] ?? 1);
          if (cur > 0.5) ai.confirmWeights['5mF'] = Math.max(0.3, cur - 0.02);
        }
      }

      if (analysis.signal === 'CHOP_SKIP' && !isCooldown) {
        cooldownMap[symbol] = Date.now() + (settings.chopCooldownMins * 60 * 1000);
      }

      marketCache[symbol] = {
        symbol,
        price: currentPrice,
        priceUpdatedAt: new Date().toISOString(),
        candles: candles1m.slice(-30),
        analysis,
        isCooldown: cooldownExpiry > now,
        cooldownRemainingSeconds,
        sarFlip: pendingFlips[symbol] || null,
        updatedAt: new Date().toISOString()
      };

      minuteBook.record(symbol, currentPrice, analysis, { t: marketCache[symbol].updatedAt });

      if (analysis.signal === 'CHOP_SKIP') skip.chop++;
      else if (analysis.signal !== 'BUY' && analysis.signal !== 'SHORT') skip.hold++;

      if (pendingFlips[symbol] && (now - pendingFlips[symbol].time) > 300000) {
        delete pendingFlips[symbol];
      }

      if (broker.circuitBroken || !isBotActive || isCooldown) {
        if (isCooldown) skip.cooldown++;
        return;
      }
      if (broker.positions.some(p => p.symbol === symbol)) return;

      const { minConfidence, minOpportunity } = effectiveThresholds();
      const meetsConfidence = analysis.confidence >= minConfidence;
      const meetsOpportunity = analysis.opportunityScore >= minOpportunity;
      const isMTFConfirmed = !analysis.mtf || analysis.mtf.isConfirmed;
      if (analysis.signal !== 'BUY' && analysis.signal !== 'SHORT') return;
      if (!isMTFConfirmed) { skip.mtf++; return; }
      if (!meetsConfidence || !meetsOpportunity) { skip.score++; return; }

      if (analysis.signal === 'BUY') {
        candidates.push({ symbol, currentPrice, analysis, side: 'LONG' });
      } else if (analysis.signal === 'SHORT') {
        candidates.push({ symbol, currentPrice, analysis, side: 'SHORT' });
      }
    }));

    if (broker.circuitBroken) {
      pausedByCircuit = true;
      isBotActive = false;
      if (typeof broker.flattenAll === 'function') {
        await broker.flattenAll(ai, currentPrices);
      }
      return;
    }
  }

  if (!isBotActive || broker.circuitBroken) return;
  if (!netOnline) {
    console.log('[NET] Offline — holding book, no new entries until internet returns');
    return;
  }
  if (settings.intradayEnabled !== true) return; // 5m/1m entries have no measured edge; swing mode trades instead

  candidates.sort((a, b) => (b.analysis.opportunityScore || 0) - (a.analysis.opportunityScore || 0));
  const maxNew = Math.min(5, Math.max(2, effectiveMaxPositions() - broker.positions.length));
  let opened = 0;
  for (const c of candidates) {
    if (opened >= maxNew) break;
    if (broker.positions.length >= effectiveMaxPositions()) break;
    if (broker.positions.some(p => p.symbol === c.symbol)) continue;
    const blocked = qualityBlock(c.analysis, c.side);
    if (blocked) {
      if (marketCache[c.symbol]) marketCache[c.symbol].entryBlock = blocked;
      skip.quality[blocked] = (skip.quality[blocked] || 0) + 1;
      continue;
    }
    const metaBlock = metaFilter.gate(c.analysis, c.side, {
      enabled: settings.metaEnabled !== false,
      thresholdOverride: settings.metaThreshold > 0 ? settings.metaThreshold / 100 : null
    });
    if (metaBlock) {
      if (marketCache[c.symbol]) marketCache[c.symbol].entryBlock = metaBlock;
      skip.quality[metaBlock.startsWith('Meta') ? 'meta' : 'sideGuard'] = (skip.quality[metaBlock.startsWith('Meta') ? 'meta' : 'sideGuard'] || 0) + 1;
      continue;
    }
    if (c.analysis && !c.analysis.entrySight) {
      c.analysis.entrySight = buildEntrySight(c.analysis, c.side);
    }
    const result = await broker.openPosition(c.symbol, c.currentPrice, c.analysis, c.side, options);
    if (result && result.success) opened++;
  }
  if (opened === 0 && Date.now() - lastScanSkipLog > 45000) {
    lastScanSkipLog = Date.now();
    const q = Object.entries(skip.quality).map(([k, v]) => `${k}:${v}`).join(', ') || 'none';
    console.log(`[SCAN] no new entries | candidates ${candidates.length} | HOLD ${skip.hold} chop ${skip.chop} cooldown ${skip.cooldown} mtf ${skip.mtf} score ${skip.score} | quality ${q} | 5mF ${fiveMinBook.hits}H/${fiveMinBook.misses}M`);
  }
}

async function guardedTick() {
  if (tickInFlight) {
    if (Date.now() - lastScanSkipLog > 15000) {
      lastScanSkipLog = Date.now();
      console.log('[SCAN] Previous universe scan still running — entries wait, stops still update');
      if (Date.now() - tickStartTime > 40000) {
        console.warn('[SCAN] Universe scan hung >40s — auto-clearing scan lock to resume');
        tickInFlight = false;
      }
    }
    return;
  }
  tickInFlight = true;
  tickStartTime = Date.now();
  const started = tickStartTime;
  try {
    await Promise.race([
      marketTradingTick(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Scan timeout after 25s')), 25000))
    ]);
    console.log(`[SCAN] universe done in ${Date.now() - started}ms | open ${broker.positions.length}/${effectiveMaxPositions()}`);
  } catch (err) {
    console.error('[SCAN] error:', err.message);
  } finally {
    tickInFlight = false;
  }
}

let swingScanner = null;
function startSwing() {
  swingScanner = new SwingScanner({
    ai, broker,
    getSettings: () => settings,
    fetchKlines: (sym, interval, limit) => exchange.fetchKlines(sym, interval, limit),
    isActive: () => isBotActive,
    isOnline: () => netOnline,
    isPaper: () => exchange.TRADING_MODE !== 'live',
    tradeOptions: tradeOptionsFromSettings
  });
  swingScanner.start();
}

async function initMetaFilter() {
  try {
    await metaFilter.init();
    // Seed the dataset from every stored trade history we still have (deduped by trade id).
    let added = metaFilter.importHistory(broker.tradeHistory || []);
    const backup = tryParseJsonFile(DATA_BACKUP_FILE);
    added += metaFilter.importHistory(backup?.broker?.tradeHistory || []);
    if (added) console.log(`[META] imported ${added} historical trades into the training set (total ${metaFilter.dataset.length})`);
    const run = () => metaFilter.retrain().catch(e => console.error('[META] retrain error:', e.message));
    setTimeout(run, 90 * 1000);                    // shortly after boot
    setInterval(run, 6 * 60 * 60 * 1000);          // then every 6h; promotion only if holdout beats champion
  } catch (err) {
    console.error('[META] init failed (filter disabled this run):', err.message);
  }
}

(async () => {
  while (true) {
    try {
      await exchange.waitForInternet('boot');
      await ai.ready();
      await initMetaFilter();
      if (exchange.TRADING_MODE === 'live') {
        console.log('======================================================');
        console.log('LIVE MODE', exchange.USE_TESTNET ? '(FUTURES TESTNET)' : '(FUTURES REAL MONEY)');
        console.log(`Leverage cap: ${exchange.FUTURES_LEVERAGE}x | Daily loss halt: ${exchange.MAX_DAILY_LOSS_PERCENT}%`);
        console.log('Bot starts PAUSED. Toggle it on from the dashboard after checking the token.');
        console.log('======================================================');
        await broker.syncFromExchange();
      }
      await backfill1mHistory();
      startKlineSocket();
      startStoredReplay();
      startSwing();
      await manageOpenPositions();
      await guardedTick();
      netOnline = true;
      setInterval(() => { manageOpenPositions(); }, 1500);
      setInterval(guardedTick, 8000);
      setInterval(async () => {
        const ok = await exchange.checkInternet();
        if (!ok) {
          if (netOnline) console.warn('[NET] Internet lost — waiting and rechecking. Stops still update from last ticks.');
          netOnline = false;
          await exchange.waitForInternet('live');
          netOnline = true;
          return;
        }
        if (!netOnline) console.log('[NET] Internet restored');
        netOnline = true;
      }, 10000);
      return;
    } catch (err) {
      console.error('Boot failed:', err.message, '— waiting, then retrying (will not quit)');
      await new Promise(r => setTimeout(r, 5000));
    }
  }
})();

app.get('/api/state', async (req, res) => {
  const prices = {};
  const opportunities = [];

  for (const [sym, data] of Object.entries(marketCache)) {
    prices[sym] = data.price;
    const smc = data.analysis.smcStructure;
    opportunities.push({
      symbol: sym,
      price: data.price,
      signal: data.analysis.signal,
      confidence: data.analysis.confidence,
      opportunityScore: data.analysis.opportunityScore,
      adx: data.analysis.adx ? data.analysis.adx.adx : 20,
      isCooldown: data.isCooldown,
      cooldownRemainingSeconds: data.cooldownRemainingSeconds,
      mtf: data.analysis.mtf,
      reasons: data.analysis.reasons,
      smcSignal: smc?.smcSignal || 'NEUTRAL',
      structureState: smc?.structureState || 'UNDEFINED',
      lastCHoCH: smc?.lastCHoCH || null,
      lastBOS: smc?.lastBOS || null,
      pdh: data.analysis.pdLevels?.pdh || null,
      pdl: data.analysis.pdLevels?.pdl || null,
      isAbovePDH: data.analysis.pdLevels?.isAbovePDH || false,
      isBelowPDL: data.analysis.pdLevels?.isBelowPDL || false,
      currentSession: data.analysis.sessionLevels?.currentSession || 'OFFHOURS',
      cvd: data.analysis.cvd || null,
      sarFlip: data.sarFlip || null,
      fiveMin: data.analysis.fiveMin || null
    });
  }

  opportunities.sort((a, b) => b.opportunityScore - a.opportunityScore);

  const portfolio = await Promise.resolve(broker.getPortfolioMetrics(prices));

  res.json({
    isBotActive,
    settings,
    watchedCoins: WATCHED_COINS,
    marketData: marketCache,
    opportunities,
    portfolio,
    positions: broker.positions,
    tradeHistory: allClosedTrades(),
    dailyStats: getDailyStats(),
    tradeHistoryDays: null,
    tradeHistorySaved: (broker.tradeHistory || []).length,
    aiMetrics: ai.exportState(),
    fiveMinForecast: {
      hits: fiveMinBook.hits,
      misses: fiveMinBook.misses,
      accuracy: fiveMinBook.accuracy(),
      recent: (fiveMinBook.recent || []).slice(0, 20)
    },
    marketContext: marketContext.snapshot(),
    newsFeed: newsFeed.snapshot(),
    performance: summarize(broker),
    lastBacktest,
    backtestRunning,
    runtime: {
      mode: exchange.TRADING_MODE,
      testnet: exchange.USE_TESTNET,
      liveRequiresToken: exchange.TRADING_MODE === 'live',
      leverage: exchange.FUTURES_LEVERAGE,
      maxDailyLossPercent: exchange.MAX_DAILY_LOSS_PERCENT,
      circuitBroken: !!broker.circuitBroken,
      circuitReason: broker.circuitReason || null,
      nnReady: !!ai.nnReady,
      entriesPausedReason: entriesPausedReason(),
      oneMinuteBars: Object.fromEntries(
        WATCHED_COINS.map(s => [s, (klineStore1m[s] || []).length])
      )
    }
  });
});

// ── News & sentiment snapshot ─────────────────────────────────────────────────
app.get('/api/news', (req, res) => {
  res.json(newsFeed.snapshot());
});

// ── Exchange info ─────────────────────────────────────────────────────────────
app.get('/api/exchange', (req, res) => {
  res.json({
    exchangeId: exchangeCcxt.EXCHANGE_ID,
    isBinance: exchangeCcxt.IS_BINANCE,
    mode: exchange.TRADING_MODE,
    testnet: exchange.USE_TESTNET,
    leverage: exchange.FUTURES_LEVERAGE
  });
});

app.get('/api/settings', (req, res) => {
  res.json(settings);
});

app.get('/api/swing', (req, res) => {
  res.json(swingScanner ? swingScanner.status() : { enabled: false, note: 'scanner not started yet' });
});

app.get('/api/meta', (req, res) => {
  res.json(metaFilter.status());
});

app.post('/api/meta/retrain', requireControl, async (req, res) => {
  const report = await metaFilter.retrain();
  res.json({ report, status: metaFilter.status() });
});

app.post('/api/settings', requireControl, (req, res) => {
  const n = req.body;
  settings = {
    ...settings, ...n,
    sizingMode:             n.sizingMode === 'FIXED_USD' ? 'FIXED_USD' : 'PERCENT',
    allocationPercent:      Math.max(0.01,  Math.min(0.50, parseFloat(n.allocationPercent      || settings.allocationPercent))),
    fixedTradeAmountUSD:    Math.max(2,     Math.min(10000, parseFloat(n.fixedTradeAmountUSD   || settings.fixedTradeAmountUSD || 10))),
    riskMode:               n.riskMode === 'FIXED_USD' ? 'FIXED_USD' : 'PERCENT',
    maxRiskPerTradePercent: Math.max(0.005, Math.min(0.10, parseFloat(n.maxRiskPerTradePercent || settings.maxRiskPerTradePercent || 0.02))),
    fixedRiskUSD:           Math.max(0.1,   Math.min(1000, parseFloat(n.fixedRiskUSD           || settings.fixedRiskUSD || 1.0))),
    maxPositions:           Math.max(1,     Math.min(25,   parseInt(n.maxPositions           || settings.maxPositions))),
    minConfidence:          Math.max(30,    Math.min(90,   parseInt(n.minConfidence          || settings.minConfidence))),
    minOpportunityScore:    Math.max(30,    Math.min(90,   parseInt(n.minOpportunityScore    || settings.minOpportunityScore))),
    slMultiplier:           Math.max(0.5,   Math.min(5.0,  parseFloat(n.slMultiplier         || settings.slMultiplier))),
    tpMultiplier:           Math.max(1.0,   Math.min(10.0, parseFloat(n.tpMultiplier         || settings.tpMultiplier))),
    slMode:                 'POSITION',
    positionStopPercent:    Math.max(0.5,   Math.min(3.0,  parseFloat(n.positionStopPercent  || settings.positionStopPercent || 1.2))),
    positionTpPercent:      Math.max(0.8,   Math.min(6.0,  parseFloat(n.positionTpPercent    || settings.positionTpPercent || 3.0))),
    chopCooldownMins:       Math.max(1,     Math.min(60,   parseInt(n.chopCooldownMins       || settings.chopCooldownMins))),
    slCooldownMins:         Math.max(1,     Math.min(120,  parseInt(n.slCooldownMins         || settings.slCooldownMins))),
    stopAndReverse:         n.stopAndReverse !== undefined ? Boolean(n.stopAndReverse) : settings.stopAndReverse,
    usePDHPDL:              n.usePDHPDL     !== undefined ? Boolean(n.usePDHPDL)      : settings.usePDHPDL,
    useSessionLevels:       n.useSessionLevels !== undefined ? Boolean(n.useSessionLevels) : settings.useSessionLevels,
    smcEnabled:             n.smcEnabled    !== undefined ? Boolean(n.smcEnabled)     : settings.smcEnabled,
    qualityMode:            n.qualityMode !== undefined ? Boolean(n.qualityMode) : settings.qualityMode,
    tradeLiquidHoursOnly:   n.tradeLiquidHoursOnly !== undefined ? Boolean(n.tradeLiquidHoursOnly) : settings.tradeLiquidHoursOnly,
    maxSameDirection:       Math.max(1, Math.min(20, parseInt(n.maxSameDirection || settings.maxSameDirection || 8))),
    maxDailyLossPercent:    Math.max(1, Math.min(15, parseFloat(n.maxDailyLossPercent || settings.maxDailyLossPercent || 4))),
    metaEnabled:            n.metaEnabled !== undefined ? Boolean(n.metaEnabled) : settings.metaEnabled !== false,
    metaThreshold:          n.metaThreshold !== undefined ? Math.max(0, Math.min(80, parseFloat(n.metaThreshold) || 0)) : (settings.metaThreshold || 0),
    intradayEnabled:        n.intradayEnabled !== undefined ? Boolean(n.intradayEnabled) : settings.intradayEnabled === true,
    swingEnabled:           n.swingEnabled !== undefined ? Boolean(n.swingEnabled) : settings.swingEnabled !== false,
    swingAllowLongs:        n.swingAllowLongs !== undefined ? Boolean(n.swingAllowLongs) : settings.swingAllowLongs === true,
    swingMaxPositions:      Math.max(1, Math.min(8, parseInt(n.swingMaxPositions || settings.swingMaxPositions || 4))),
    swingAllocationPercent: Math.max(0.01, Math.min(0.20, parseFloat(n.swingAllocationPercent || settings.swingAllocationPercent || 0.08))),
    swingStopPercent:       Math.max(1, Math.min(3, parseFloat(n.swingStopPercent || settings.swingStopPercent || 3))),
    swingTpPercent:         Math.max(2, Math.min(6, parseFloat(n.swingTpPercent || settings.swingTpPercent || 6))),
    swingMaxHoldHours:      Math.max(4, Math.min(240, parseFloat(n.swingMaxHoldHours || settings.swingMaxHoldHours || 72)))
  };
  if (broker && !broker.live) broker.maxDailyLossPercent = settings.maxDailyLossPercent;
  settings = applyQualityCaps(settings);

  persistState();
  res.json({ success: true, settings });
});

app.post('/api/bot/toggle', requireControl, (req, res) => {
  if (broker.circuitBroken || !isBotActive) {
    if (exchange.TRADING_MODE === 'live' && broker.circuitBroken) {
      return res.status(400).json({ success: false, error: broker.circuitReason || 'Circuit breaker is tripped' });
    }
    broker.circuitBroken = false;
    broker.circuitReason = null;
    broker.dayRealizedPnL = 0;
    pausedByCircuit = false;
  }
  isBotActive = !isBotActive;
  persistState();
  res.json({ success: true, isBotActive });
});

app.post('/api/bot/reset', requireControl, async (req, res) => {
  if (exchange.TRADING_MODE === 'live') {
    return res.status(400).json({ success: false, error: 'Account reset is disabled in live mode' });
  }
  const balance = parseFloat(req.body.balance) || 10000;
  await Promise.resolve(broker.resetAccount(balance));
  res.json({ success: true, message: `Account reset to $${balance.toLocaleString()} USDT` });
});

app.post('/api/trade/manual-buy', requireControl, async (req, res) => {
  const { symbol, side = 'LONG' } = req.body;
  const market = marketCache[symbol];
  if (!market) return res.status(400).json({ success: false, error: 'Symbol data unavailable' });
  const result = await broker.openPosition(symbol, market.price, market.analysis, side, tradeOptionsFromSettings());
  res.json(result);
});

app.post('/api/trade/close', requireControl, async (req, res) => {
  const { positionId } = req.body;
  const pos = broker.positions.find(p => p.id === positionId);
  if (!pos) return res.status(404).json({ success: false, error: 'Position not found' });
  const market = marketCache[pos.symbol];
  const exitPrice = market ? market.price : pos.entryPrice;
  const closed = await broker.closePosition(pos.id, exitPrice, 'Manual User Close', ai);
  res.json({ success: true, closed });
});

function snapshotOneMinuteBooks(symbols) {
  const out = {};
  for (const s of symbols) {
    out[s] = (klineStore1m[s] || []).map((c) => ({ ...c }));
  }
  return out;
}

function replaySymbols() {
  const ready = WATCHED_COINS.filter((s) => (klineStore1m[s] || []).length >= 80);
  return ready.length ? ready : WATCHED_COINS.slice();
}

function startStoredReplay() {
  if (backtestRunning) return;
  const symbols = replaySymbols();
  const oneMinuteBooks = snapshotOneMinuteBooks(symbols);
  const haveData = symbols.some((s) => (oneMinuteBooks[s] || []).length >= 80);
  if (!haveData) {
    console.log('[REPLAY] No stored 1m history yet — skip');
    return;
  }
  backtestRunning = true;
  lastBacktest = { ok: true, running: true, startedAt: new Date().toISOString(), source: 'stored-1m' };
  console.log('[REPLAY] Scoring rules on stored 1m history (not waiting on new candles)');
  runBacktest({ symbols, oneMinuteBooks })
    .then((result) => {
      lastBacktest = { ...result, finishedAt: new Date().toISOString() };
      console.log(`[REPLAY] ${result.trades} trades | WR ${result.winRate}% | PnL ${result.netProfit} | PF ${result.profitFactor} | DD ${result.maxDrawdownPercent}%`);
    })
    .catch((err) => {
      lastBacktest = { ok: false, error: err.message, finishedAt: new Date().toISOString() };
      console.error('[REPLAY] failed:', err.message);
    })
    .finally(() => { backtestRunning = false; });
}

app.post('/api/backtest', requireControl, (req, res) => {
  if (backtestRunning) {
    return res.status(409).json({ success: false, error: 'A backtest is already running' });
  }
  backtestRunning = true;
  lastBacktest = { ok: true, running: true, startedAt: new Date().toISOString() };
  res.json({ success: true, started: true });
  const bars = Math.max(200, Math.min(800, parseInt(req.body?.fiveMinBars || 400, 10)));
  const symbols = replaySymbols();
  runBacktest({ fiveMinBars: bars, symbols, oneMinuteBooks: snapshotOneMinuteBooks(symbols) })
    .then((result) => {
      lastBacktest = { ...result, finishedAt: new Date().toISOString() };
      console.log(`[BACKTEST] ${result.trades} trades | WR ${result.winRate}% | PnL ${result.netProfit} | PF ${result.profitFactor} | DD ${result.maxDrawdownPercent}%`);
    })
    .catch((err) => {
      lastBacktest = { ok: false, error: err.message, finishedAt: new Date().toISOString() };
      console.error('[BACKTEST] failed:', err.message);
    })
    .finally(() => { backtestRunning = false; });
});

app.get('/api/compare', (req, res) => {
  const reportPath = path.join(LARGE_DATA_DIR, 'compare_report.json');
  if (fs.existsSync(reportPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      return res.json({ success: true, report: data });
    } catch (e) {
      return res.status(500).json({ success: false, error: e.message });
    }
  }
  res.status(404).json({ success: false, message: 'No comparison report generated yet. Run npm run compare or POST /api/compare' });
});

let compareRunning = false;
app.post('/api/compare', (req, res) => {
  if (compareRunning) {
    return res.status(409).json({ success: false, error: 'Comparison backtest is already running' });
  }
  compareRunning = true;
  res.json({ success: true, message: 'Comparison run started in background. Refresh /api/compare in ~10 seconds.' });
  const { runComparison } = require('./backtest_compare');
  runComparison()
    .then(() => {
      console.log('[COMPARE] Manual run completed successfully');
    })
    .catch((err) => {
      console.error('[COMPARE] Error during manual run:', err.message);
    })
    .finally(() => {
      compareRunning = false;
    });
});

function shutdownPersist(signal) {
  console.log(`[EXIT] ${signal} — saving learning + book`);
  try { persistState(); } catch (e) { console.error('Save on exit failed:', e.message); }
  process.exit(0);
}
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err && err.stack ? err.stack : err);
  try { persistState(); } catch (e) { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason);
});

server.on('error', (err) => {
  console.error('[HTTP]', err.message);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n======================================================`);
  console.log(`AutoTread: http://0.0.0.0:${PORT}`);
  console.log(`Mode: ${exchange.TRADING_MODE}${exchange.USE_TESTNET ? ' / testnet' : ''}`);
  console.log(`NN persisted | Wilder ADX | SMC history | 26h 1m + WS | tick lock`);
  console.log(`Quality: ${settings.qualityMode !== false ? 'ON' : 'OFF'} | maxPos ${effectiveMaxPositions()} | sameDir ${settings.maxSameDirection} | SAR ${settings.stopAndReverse ? 'ON' : 'OFF'}`);
  console.log(`======================================================\n`);
});
