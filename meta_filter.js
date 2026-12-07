/**
 * Meta-label trade filter.
 *
 * The rules engine proposes a trade (side + features). This model answers one
 * question only: "will THIS trade, on THIS side, finish net-positive after fees?"
 * It is trained on closed-trade outcomes (and optionally simulated outcomes from
 * the walk-forward harness) and is used purely as a gate, never as a vote.
 *
 * Safety design (so it can only help or stay out of the way):
 *  - Champion/challenger: a new model is promoted only if it beats a coin flip AND the
 *    current champion on a newest-by-time holdout it never trained on.
 *  - The gate threshold is chosen on that holdout to maximise average PnL, and the
 *    filter only goes live if the kept trades beat the unfiltered baseline.
 *  - Until a model is promoted the gate is OFF (trades are not blocked by the model).
 *  - A per-side rolling expectancy guard pauses a side that keeps losing, with a
 *    periodic probe trade so it can recover.
 */
const fs = require('fs');
const path = require('path');
const tf = require('@tensorflow/tfjs');
const { DATA_DIR } = require('./paths');

const META_MODEL_FILE = path.join(DATA_DIR, 'meta_model.json');
const META_DATASET_FILE = path.join(DATA_DIR, 'meta_dataset.json');
const MAX_ROWS = 30000;
const MIN_TRAIN_ROWS = 150;
const MIN_HOLDOUT_ROWS = 60;
const MIN_PROMOTE_AUC = 0.55;
const INPUT_DIM = 30;

const TREND = { BULLISH: 1, BEARISH: -1, NEUTRAL: 0 };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Build the model input from a (slim or full) analysis object.
 * Everything is expressed relative to the trade direction, so a LONG and a SHORT
 * with the same "quality" look the same to the model (this was the core bug of the
 * old net, which saw mirror-image trades with the same label).
 */
function buildVector(analysis, side, tsMs) {
  if (!analysis || !Array.isArray(analysis.features) || analysis.features.length !== 15) return null;
  const dir = side === 'SHORT' ? -1 : 1;
  const f = analysis.features;
  // Directional features are multiplied by dir; magnitude-only features are kept.
  // idx (0-based): 0 mom,2 ema,6 macd,8 smc,9 pdl,10 cvd,11 vwap,12 orb,13 ib,14 fvg/poc are signed
  const signedIdx = new Set([0, 2, 6, 8, 9, 10, 11, 12, 13, 14]);
  const out = f.map((v, i) => (signedIdx.has(i) ? v * dir : v));
  // rsi: distance from neutral in trade direction (>0 = room to run, <0 = stretched)
  out[1] = (0.5 - f[1]) * dir * 2;
  // bollinger position: >0 means price is on the "good" side for the trade
  out[5] = (f[5] - 0.5) * dir * 2;

  const mtf = analysis.mtf || {};
  const align = (k) => (TREND[mtf[k]] ?? 0) * dir;
  const es = analysis.entrySight || {};
  const ctx = es.marketContext || {};
  const btcSide = ctx.btcRegime?.side;
  const btc = btcSide === 'SHORT' ? -1 : btcSide === 'LONG' ? 1 : 0;
  const t = Number.isFinite(tsMs) ? new Date(tsMs) : new Date();
  const hr = t.getUTCHours() + t.getUTCMinutes() / 60;
  const net = analysis.rawScores?.netScore;

  out.push(
    align('5m'), align('15m'), align('1h'), align('4h'),            // 15-18
    btc * dir,                                                     // 19
    clamp((ctx.btcRegime?.ret1h || 0) * dir / 3, -1, 1),           // 20
    clamp((ctx.funding?.ratePct || 0) * dir * -10, -1, 1),         // 21 funding crowding vs trade
    clamp(((ctx.longShort?.longRatio ?? 0.5) - 0.5) * dir * -4, -1, 1), // 22 crowd positioning
    clamp(((ctx.fearGreed?.value ?? 50) - 50) / 50, -1, 1),        // 23
    clamp((analysis.confidence || 0) / 100, 0, 1),                 // 24
    clamp((analysis.opportunityScore || 0) / 100, 0, 1),           // 25
    clamp(((Number.isFinite(net) ? net : 0) * dir) / 30, -1, 1),   // 26 agreement of rule score with side
    Math.sin((hr / 24) * 2 * Math.PI),                             // 27
    Math.cos((hr / 24) * 2 * Math.PI),                             // 28
    dir                                                            // 29 side
  );
  return out.length === INPUT_DIM ? out : null;
}

function auc(probs, labels) {
  const idx = probs.map((p, i) => i).sort((a, b) => probs[a] - probs[b]);
  let rankSum = 0;
  let np = 0;
  let nn = 0;
  // average ranks for ties
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && probs[idx[j + 1]] === probs[idx[i]]) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      if (labels[idx[k]]) { rankSum += avgRank; np++; } else nn++;
    }
    i = j + 1;
  }
  if (!np || !nn) return 0.5;
  return (rankSum - (np * (np + 1)) / 2) / (np * nn);
}

function buildNet() {
  const model = tf.sequential();
  // Deliberately tiny + regularised: trade datasets are small and noisy.
  model.add(tf.layers.dense({
    units: 12, activation: 'relu', inputShape: [INPUT_DIM],
    kernelRegularizer: tf.regularizers.l2({ l2: 0.01 })
  }));
  model.add(tf.layers.dropout({ rate: 0.25 }));
  model.add(tf.layers.dense({ units: 1, activation: 'sigmoid', kernelRegularizer: tf.regularizers.l2({ l2: 0.01 }) }));
  model.compile({ optimizer: tf.train.adam(0.01), loss: 'binaryCrossentropy' });
  return model;
}

async function fitNet(rows, epochs = 60) {
  const model = buildNet();
  const pos = rows.filter(r => r.y === 1).length;
  const neg = rows.length - pos;
  const wPos = pos ? rows.length / (2 * pos) : 1;
  const wNeg = neg ? rows.length / (2 * neg) : 1;
  const xs = tf.tensor2d(rows.map(r => r.x));
  const ys = tf.tensor2d(rows.map(r => [r.y]));
  try {
    await model.fit(xs, ys, {
      epochs,
      batchSize: Math.min(64, Math.max(16, Math.floor(rows.length / 10))),
      shuffle: true,
      verbose: 0,
      classWeight: { 0: wNeg, 1: wPos }
    });
  } finally {
    xs.dispose();
    ys.dispose();
  }
  return model;
}

function predictRows(model, rows) {
  if (!rows.length) return [];
  const xs = tf.tensor2d(rows.map(r => r.x));
  const p = model.predict(xs);
  const out = Array.from(p.dataSync());
  xs.dispose();
  p.dispose();
  return out;
}

/** Pick the probability cut-off that maximises avg PnL% on the holdout. */
function chooseThreshold(probs, rows) {
  const base = rows.reduce((s, r) => s + r.pnl, 0) / rows.length;
  const baseWin = rows.filter(r => r.y === 1).length / rows.length;
  const sorted = [...new Set(probs.map(p => Number(p.toFixed(3))))].sort((a, b) => a - b);
  let best = null;
  for (const th of sorted) {
    const kept = rows.filter((_, i) => probs[i] >= th);
    if (kept.length < Math.max(25, rows.length * 0.2)) continue;
    const avg = kept.reduce((s, r) => s + r.pnl, 0) / kept.length;
    const win = kept.filter(r => r.y === 1).length / kept.length;
    if (!best || avg > best.avgPnl) best = { threshold: th, kept: kept.length, avgPnl: avg, winRate: win };
  }
  return { base: { n: rows.length, avgPnl: base, winRate: baseWin }, best };
}

class MetaFilter {
  constructor() {
    this.model = null;
    this.ready = false;           // promoted champion exists
    this.threshold = 0.5;
    this.info = { trainedAt: null, rows: 0, holdoutAuc: null, status: 'untrained', reason: 'no model yet' };
    this.dataset = [];
    this.seen = new Set();
    this.training = false;
    this.sideLog = { LONG: [], SHORT: [] };
    this.lastProbe = { LONG: 0, SHORT: 0 };
  }

  async init() {
    this.loadDataset();
    if (fs.existsSync(META_MODEL_FILE)) {
      try {
        const raw = JSON.parse(fs.readFileSync(META_MODEL_FILE, 'utf8'));
        const buf = Buffer.from(raw.weightData, 'base64');
        this.model = await tf.loadLayersModel(tf.io.fromMemory({
          modelTopology: raw.modelTopology,
          weightSpecs: raw.weightSpecs,
          weightData: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        }));
        this.threshold = raw.threshold ?? 0.5;
        this.info = raw.info || this.info;
        this.ready = !!raw.ready;
        console.log(`[META] Loaded champion (holdout AUC ${this.info.holdoutAuc?.toFixed?.(3)}, threshold ${this.threshold.toFixed(2)}, ready=${this.ready})`);
      } catch (err) {
        console.error('[META] load failed:', err.message);
      }
    }
    this.rebuildSideLog();
  }

  /** Rolling per-side results come from real (live) trades only, newest last. */
  rebuildSideLog() {
    this.sideLog = { LONG: [], SHORT: [] };
    const live = this.dataset.filter(r => r.src === 'live').sort((a, b) => a.t - b.t);
    for (const r of live) this.pushSideLog(r.side, r.pnl);
  }

  loadDataset() {
    try {
      if (fs.existsSync(META_DATASET_FILE)) {
        const rows = JSON.parse(fs.readFileSync(META_DATASET_FILE, 'utf8'));
        if (Array.isArray(rows)) {
          this.dataset = rows.filter(r => Array.isArray(r.x) && r.x.length === INPUT_DIM);
          for (const r of this.dataset) if (r.id) this.seen.add(r.id);
        }
      }
    } catch (err) {
      console.error('[META] dataset load failed:', err.message);
    }
  }

  saveDataset() {
    try {
      if (this.dataset.length > MAX_ROWS) this.dataset = this.dataset.slice(-MAX_ROWS);
      fs.writeFileSync(META_DATASET_FILE, JSON.stringify(this.dataset));
    } catch (err) {
      console.error('[META] dataset save failed:', err.message);
    }
  }

  /** Convert a closed trade (full record) into a training row. */
  rowFromTrade(t) {
    if (t.mode === 'SWING') return null; // swing trades live on a different timeframe; keep them out of the intraday training set
    const side = t.side === 'SHORT' ? 'SHORT' : 'LONG';
    const ts = new Date(t.entryTime || t.exitTime || 0).getTime();
    const x = buildVector(t.analysis, side, ts);
    if (!x || !Number.isFinite(t.profitPercent)) return null;
    return {
      id: t.id || null, t: ts || Date.now(), side, symbol: t.symbol,
      x, y: t.netProfit > 0 ? 1 : 0, pnl: t.profitPercent, src: 'live'
    };
  }

  /** Called on every closed trade. Cheap: stores a row, never trains inline. */
  record(trade) {
    if (trade.mode === 'SWING') return;
    const row = this.rowFromTrade(trade);
    this.pushSideLog(trade.side === 'SHORT' ? 'SHORT' : 'LONG', Number(trade.profitPercent) || 0);
    if (!row) return;
    if (row.id && this.seen.has(row.id)) return;
    if (row.id) this.seen.add(row.id);
    this.dataset.push(row);
    this._dirty = (this._dirty || 0) + 1;
    if (this._dirty >= 5) { this._dirty = 0; this.saveDataset(); }
  }

  /** Import trades from a data_store-style file (dedup by id). */
  importHistory(trades) {
    let n = 0;
    for (const t of trades || []) {
      const row = this.rowFromTrade(t);
      if (!row) continue;
      if (row.id && this.seen.has(row.id)) continue;
      if (row.id) this.seen.add(row.id);
      this.dataset.push(row);
      n++;
    }
    if (n) {
      this.dataset.sort((a, b) => a.t - b.t);
      this.saveDataset();
      this.rebuildSideLog();
    }
    return n;
  }

  /** Add simulated rows from the walk-forward harness. */
  addRows(rows) {
    for (const r of rows) {
      if (!Array.isArray(r.x) || r.x.length !== INPUT_DIM) continue;
      this.dataset.push({ ...r, src: r.src || 'sim' });
    }
    this.dataset.sort((a, b) => a.t - b.t);
    this.saveDataset();
  }

  pushSideLog(side, pnl) {
    const arr = this.sideLog[side === 'SHORT' ? 'SHORT' : 'LONG'];
    arr.push(pnl);
    if (arr.length > 60) arr.shift();
  }

  predict(analysis, side) {
    if (!this.model) return null;
    const x = buildVector(analysis, side, Date.now());
    if (!x) return null;
    return tf.tidy(() => this.model.predict(tf.tensor2d([x])).dataSync()[0]);
  }

  /**
   * Gate decision for a candidate entry. Returns null to allow, or a reason string to block.
   * opts: { enabled, thresholdOverride }
   */
  gate(analysis, side, opts = {}) {
    if (opts.enabled === false) return null;
    const dir = side === 'SHORT' ? 'SHORT' : 'LONG';

    // Per-side expectancy guard (works even before a model is promoted).
    const log = this.sideLog[dir];
    if (log.length >= 30) {
      const avg = log.reduce((a, b) => a + b, 0) / log.length;
      const wr = log.filter(p => p > 0).length / log.length;
      if (avg < -0.15 && wr < 0.4) {
        const now = Date.now();
        if (now - this.lastProbe[dir] < 2 * 60 * 60 * 1000) {
          return `${dir} side paused (last ${log.length} trades avg ${avg.toFixed(2)}%, win ${(wr * 100).toFixed(0)}%)`;
        }
        this.lastProbe[dir] = now; // allow one probe trade every 2h so the side can recover
      }
    }

    if (!this.ready || !this.model) return null;
    const p = this.predict(analysis, dir);
    if (p == null) return null;
    analysis.metaProb = Math.round(p * 1000) / 10;
    const th = Number.isFinite(opts.thresholdOverride) && opts.thresholdOverride > 0
      ? opts.thresholdOverride : this.threshold;
    if (p < th) return `Meta filter: win probability ${(p * 100).toFixed(1)}% < ${(th * 100).toFixed(1)}%`;
    return null;
  }

  async save(model, extra) {
    await model.save(tf.io.withSaveHandler(async (artifacts) => {
      fs.writeFileSync(META_MODEL_FILE, JSON.stringify({
        modelTopology: artifacts.modelTopology,
        weightSpecs: artifacts.weightSpecs,
        weightData: Buffer.from(artifacts.weightData).toString('base64'),
        ...extra
      }));
      return { modelArtifactsInfo: { dateSaved: new Date(), modelTopologyType: 'JSON' } };
    }));
  }

  /**
   * Train a challenger on older data, validate on the newest slice, promote only if it clearly wins.
   * Returns the report (also stored in this.info).
   */
  async retrain({ quiet = false } = {}) {
    if (this.training) return { status: 'busy' };
    this.training = true;
    const log = (...a) => { if (!quiet) console.log('[META]', ...a); };
    try {
      const rows = [...this.dataset].sort((a, b) => a.t - b.t);
      if (rows.length < MIN_TRAIN_ROWS + MIN_HOLDOUT_ROWS) {
        this.info = { ...this.info, status: 'waiting', reason: `need ${MIN_TRAIN_ROWS + MIN_HOLDOUT_ROWS} rows, have ${rows.length}`, rows: rows.length };
        return this.info;
      }
      const cut = Math.floor(rows.length * 0.8);
      const train = rows.slice(0, cut);
      const hold = rows.slice(cut);
      if (hold.length < MIN_HOLDOUT_ROWS) {
        this.info = { ...this.info, status: 'waiting', reason: 'holdout too small', rows: rows.length };
        return this.info;
      }
      const holdY = hold.map(r => r.y);

      const challenger = await fitNet(train);
      const chProbs = predictRows(challenger, hold);
      const chAuc = auc(chProbs, holdY);

      let champAuc = null;
      if (this.model) champAuc = auc(predictRows(this.model, hold), holdY);

      const thr = chooseThreshold(chProbs, hold);
      const improves = thr.best && thr.best.avgPnl > thr.base.avgPnl + 0.02 && thr.best.winRate > thr.base.winRate;
      const beatsChampion = champAuc == null || chAuc >= champAuc;
      const pass = chAuc >= MIN_PROMOTE_AUC && improves && beatsChampion;

      const report = {
        trainedAt: new Date().toISOString(),
        rows: rows.length,
        trainRows: train.length,
        holdoutRows: hold.length,
        holdoutAuc: chAuc,
        championAuc: champAuc,
        baseWinRate: thr.base.winRate,
        baseAvgPnl: thr.base.avgPnl,
        filteredWinRate: thr.best?.winRate ?? null,
        filteredAvgPnl: thr.best?.avgPnl ?? null,
        keptShare: thr.best ? thr.best.kept / hold.length : null,
        threshold: thr.best?.threshold ?? null,
        status: pass ? 'promoted' : 'rejected',
        reason: pass ? 'beat coin flip and baseline on unseen newest slice'
          : (chAuc < MIN_PROMOTE_AUC ? `holdout AUC ${chAuc.toFixed(3)} < ${MIN_PROMOTE_AUC} (no usable signal)`
            : !improves ? 'filter does not improve avg PnL/win rate on holdout'
              : 'did not beat current champion')
      };
      log(`challenger AUC ${chAuc.toFixed(3)} | base win ${(thr.base.winRate * 100).toFixed(1)}% avg ${thr.base.avgPnl.toFixed(3)}% -> ${thr.best ? `filtered win ${(thr.best.winRate * 100).toFixed(1)}% avg ${thr.best.avgPnl.toFixed(3)}% keep ${(report.keptShare * 100).toFixed(0)}%` : 'no valid threshold'} => ${report.status}`);
      challenger.dispose();

      if (pass) {
        // Refit on everything (validated recipe), keep the validated threshold.
        const final = await fitNet(rows);
        if (this.model) this.model.dispose();
        this.model = final;
        this.threshold = thr.best.threshold;
        this.ready = true;
        this.info = report;
        await this.save(final, { threshold: this.threshold, info: report, ready: true });
      } else {
        this.info = { ...report, status: this.ready ? 'champion-kept' : 'rejected' };
        if (this.model && fs.existsSync(META_MODEL_FILE)) {
          // keep champion file untouched
        }
      }
      return report;
    } catch (err) {
      console.error('[META] retrain failed:', err.message);
      return { status: 'error', reason: err.message };
    } finally {
      this.training = false;
    }
  }

  status() {
    return {
      ready: this.ready,
      threshold: this.threshold,
      datasetRows: this.dataset.length,
      training: this.training,
      info: this.info,
      sideRecent: {
        LONG: summarizeSide(this.sideLog.LONG),
        SHORT: summarizeSide(this.sideLog.SHORT)
      }
    };
  }
}

function summarizeSide(arr) {
  if (!arr.length) return { n: 0, avgPnl: 0, winRate: 0 };
  return {
    n: arr.length,
    avgPnl: arr.reduce((a, b) => a + b, 0) / arr.length,
    winRate: arr.filter(p => p > 0).length / arr.length
  };
}

const metaFilter = new MetaFilter();

module.exports = { MetaFilter, metaFilter, buildVector, auc, INPUT_DIM, META_DATASET_FILE, META_MODEL_FILE, fitNet, predictRows, chooseThreshold };
