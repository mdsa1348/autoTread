/**
 * Walk-forward harness for the trade-win filter.
 *
 *   node walkforward.js [--days 45] [--tf 5m|15m] [--symbols BTCUSDT,ETHUSDT,...]
 *                       [--stride 3] [--sl 1.5] [--tp 3.5] [--save]
 *
 * 1. Pulls history and replays the live rules engine (analyzeMultiTimeframe) bar by bar.
 * 2. Simulates each entry with the SAME exit rules as the live broker (position SL/TP in
 *    net-PnL %, breakeven lock, trailing steps, 6h stale exit, round-trip fees).
 * 3. Trains the filter walk-forward: always trains on the past, tests on the next unseen
 *    slice, threshold picked on a validation slice inside the training window only.
 * 4. Prints out-of-sample win rate / avg PnL with and without the filter.
 *
 * --save adds the simulated rows to the live meta dataset and runs the champion/challenger
 * promotion, so the running server picks up a model only if it passes holdout checks.
 */
const { AIBrain } = require('./ai_engine');
const exchange = require('./exchange');
const { buildVector, auc, fitNet, predictRows, MetaFilter } = require('./meta_filter');
const tf = require('@tensorflow/tfjs');

const DEFAULT_SYMBOLS = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT',
  'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT', 'LTCUSDT', 'SUIUSDT'
];
const FEE = 0.0005;            // per side, same as PaperBroker
const MAX_HOLD_MS = 6 * 60 * 60 * 1000;
const FLAGS = { smcEnabled: true, useSessionLevels: true, usePDHPDL: true, useNeuralNet: false };

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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

/** Index of the last bar with (time + period) <= closeTime, via binary search. */
function lastCompleted(bars, periodMs, closeTime) {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time + periodMs <= closeTime) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

async function fetchHistory(symbol, days, interval = '5m') {
  const end = Date.now();
  let cursor = end - days * 86400000;
  const out = [];
  for (let guard = 0; guard < 40 && cursor < end; guard++) {
    const chunk = await exchange.fetchKlinesSince(symbol, interval, cursor, end);
    if (!chunk.length) break;
    out.push(...chunk);
    const last = chunk[chunk.length - 1].time;
    if (last <= cursor) break;
    cursor = last + 1;
    await sleep(120);
  }
  const seen = new Set();
  return out.filter(b => (seen.has(b.time) ? false : (seen.add(b.time), true))).sort((a, b) => a.time - b.time);
}

/**
 * Replicates PaperBroker position-mode exits on OHLC bars.
 * pnl is net % of invested (move % minus round-trip fees), matching profitPercent.
 */
function simulateExit(bars, i, side, slPct, tpPct, opts = {}) {
  const holdMs = opts.holdMs || MAX_HOLD_MS;
  const sc = opts.scale || 1;
  const entry = bars[i].close;
  const isShort = side === 'SHORT';
  const feePct = 2 * FEE * 100;
  const toPnl = (px) => (isShort ? (entry - px) / entry : (px - entry) / entry) * 100 - feePct;
  let sl = -slPct;
  const tp = tpPct;
  let reason = 'stale';
  let exitPnl = null;
  let exitT = null;
  for (let j = i + 1; j < bars.length; j++) {
    const b = bars[j];
    if (b.time - bars[i].time > holdMs) { exitPnl = toPnl(b.open); reason = 'stale'; exitT = b.time; break; }
    const worst = toPnl(isShort ? b.high : b.low);
    const best = toPnl(isShort ? b.low : b.high);
    // conservative: assume the adverse extreme is touched before the favourable one
    if (worst <= sl) { exitPnl = sl; reason = sl > 0 ? 'trail' : 'stop'; exitT = b.time; break; }
    if (best >= tp) { exitPnl = tp; reason = 'tp'; exitT = b.time; break; }
    // trailing steps (applyPositionPnlTrail), using this bar's best excursion
    if (best >= 1.8 * sc && 0.35 * sc > sl) sl = 0.35 * sc;
    if (best >= 2.4 * sc) sl = Math.max(sl, Math.max(0.8 * sc, best - 1.0 * sc));
    if (best >= Math.min(2.8 * sc, tp * 0.9)) sl = Math.max(sl, Math.max(1.8 * sc, best - 0.5 * sc));
    if (j === bars.length - 1) { exitPnl = toPnl(b.close); reason = 'open'; exitT = b.time; }
  }
  if (exitPnl == null) return null; // ran off the end of data
  return { pnl: exitPnl, reason, exitT };
}

async function collect(ai, symbol, bars5, tf, slPct, tpPct, stride, gate) {
  const tfMs = tf === '15m' ? 15 * 60000 : 5 * 60000;
  const exec = tf === '15m' ? aggregate(bars5, tfMs) : bars5;
  const c15 = aggregate(bars5, 15 * 60000);
  const c1h = aggregate(bars5, 3600000);
  const c4h = aggregate(bars5, 4 * 3600000);
  const c1d = aggregate(bars5, 86400000);
  const rows = [];
  let busyUntil = 0;
  for (let i = 120; i < exec.length - 2; i += stride) {
    const bar = exec[i];
    const closeT = bar.time + tfMs;
    if (closeT < busyUntil) continue;
    const h = new Date(bar.time).getUTCHours();
    if (h < 7 || h >= 22) continue; // same liquid-session idea as live qualityBlock

    const e5 = lastCompleted(bars5, 5 * 60000, closeT);
    const e15 = lastCompleted(c15, 15 * 60000, closeT);
    const e1h = lastCompleted(c1h, 3600000, closeT);
    const e4h = lastCompleted(c4h, 4 * 3600000, closeT);
    const e1d = lastCompleted(c1d, 86400000, closeT);
    if (e1h < 25 || e4h < 25 || e1d < 2) continue;

    const window = exec.slice(Math.max(0, i - 299), i + 1);
    let a;
    try {
      a = ai.analyzeMultiTimeframe(
        window,
        bars5.slice(Math.max(0, e5 - 79), e5 + 1),
        c1h.slice(Math.max(0, e1h - 49), e1h + 1),
        c4h.slice(Math.max(0, e4h - 49), e4h + 1),
        '5m_15m_1h',
        c1d.slice(Math.max(0, e1d - 4), e1d + 1),
        { ...FLAGS, symbol, candles15m: c15.slice(Math.max(0, e15 - 79), e15 + 1) }
      );
    } catch { continue; }
    if (!a || (a.signal !== 'BUY' && a.signal !== 'SHORT')) continue;
    if (gate.requireMtf && (!a.mtf || !a.mtf.isConfirmed)) continue;
    if (a.confidence < gate.minConf || a.opportunityScore < gate.minOpp) continue;
    const side = a.signal === 'SHORT' ? 'SHORT' : 'LONG';
    const x = buildVector(a, side, closeT);
    if (!x) continue;

    // simulate on the finer 5m tape from the entry close
    const startIdx = lastCompleted(bars5, 5 * 60000, closeT);
    if (startIdx < 0 || startIdx >= bars5.length - 2) continue;
    const res = simulateExit(bars5, startIdx, side, slPct, tpPct);
    if (!res) continue;
    rows.push({
      id: `SIM-${symbol}-${closeT}`, t: closeT, side, symbol, x,
      y: res.pnl > 0 ? 1 : 0, pnl: res.pnl, src: 'sim', reason: res.reason
    });
    busyUntil = closeT + 30 * 60000; // don't stack near-identical samples on one symbol
  }
  return rows;
}

async function collectSlow(ai, symbol, b1h, execName, slPct, tpPct, stride, gate, holdMs) {
  const execMs = execName === '4h' ? 4 * 3600000 : 3600000;
  const exec = execName === '4h' ? aggregate(b1h, execMs) : b1h;
  const c4h = aggregate(b1h, 4 * 3600000);
  const c1d = aggregate(b1h, 86400000);
  // Higher-timeframe "slots" shifted up one level so the engine's 5m/15m/1h votes become 1h/4h/1d (or 4h/1d/1d)
  const mid = execName === '4h' ? c1d : c4h;
  const midMs = execName === '4h' ? 86400000 : 4 * 3600000;
  const scale = tpPct / 3.5;
  const rows = [];
  let busyUntil = 0;
  for (let i = 120; i < exec.length - 2; i += stride) {
    const closeT = exec[i].time + execMs;
    if (closeT < busyUntil) continue;
    const eMid = lastCompleted(mid, midMs, closeT);
    const eD = lastCompleted(c1d, 86400000, closeT);
    if (eMid < 35 || eD < 35) continue;
    let a;
    try {
      a = ai.analyzeMultiTimeframe(
        exec.slice(Math.max(0, i - 299), i + 1),
        exec.slice(Math.max(0, i - 79), i + 1),
        c1d.slice(Math.max(0, eD - 49), eD + 1),
        c1d.slice(Math.max(0, eD - 49), eD + 1),
        '5m_15m_1h',
        c1d.slice(Math.max(0, eD - 4), eD + 1),
        { ...FLAGS, symbol, useSessionLevels: false, candles15m: mid.slice(Math.max(0, eMid - 79), eMid + 1) }
      );
    } catch { continue; }
    if (!a || (a.signal !== 'BUY' && a.signal !== 'SHORT')) continue;
    if (gate.requireMtf && (!a.mtf || !a.mtf.isConfirmed)) continue;
    if (a.confidence < gate.minConf || a.opportunityScore < gate.minOpp) continue;
    const side = a.signal === 'SHORT' ? 'SHORT' : 'LONG';
    const x = buildVector(a, side, closeT);
    if (!x) continue;
    const startIdx = lastCompleted(b1h, 3600000, closeT);
    if (startIdx < 0 || startIdx >= b1h.length - 2) continue;
    const opts = { holdMs, scale };
    const res = simulateExit(b1h, startIdx, side, slPct, tpPct, opts);
    if (!res) continue;
    const opp = simulateExit(b1h, startIdx, side === 'LONG' ? 'SHORT' : 'LONG', slPct, tpPct, opts);
    rows.push({
      id: `SIM${execName}-${symbol}-${closeT}`, t: closeT, side, symbol, x,
      y: res.pnl > 0 ? 1 : 0, pnl: res.pnl, pnlOpp: opp ? opp.pnl : null, src: 'sim-' + execName, reason: res.reason
    });
    busyUntil = res.exitT || (closeT + execMs);
  }
  return rows;
}

function stats(rows) {
  if (!rows.length) return { n: 0, win: 0, avg: 0, sum: 0 };
  const sum = rows.reduce((s, r) => s + r.pnl, 0);
  return { n: rows.length, win: rows.filter(r => r.y).length / rows.length, avg: sum / rows.length, sum };
}
const pct = (v) => `${(v * 100).toFixed(1)}%`;

async function walkForward(rows, folds = 5) {
  const sorted = [...rows].sort((a, b) => a.t - b.t);
  const firstTrain = Math.floor(sorted.length * 0.4);
  const step = Math.floor((sorted.length - firstTrain) / folds);
  const oosProbs = [];
  const oosRows = [];
  const foldAucs = [];
  const chosen = [];
  for (let k = 0; k < folds; k++) {
    const trainEnd = firstTrain + k * step;
    const testEnd = k === folds - 1 ? sorted.length : trainEnd + step;
    const trainAll = sorted.slice(0, trainEnd);
    const test = sorted.slice(trainEnd, testEnd);
    const valCut = Math.floor(trainAll.length * 0.8);
    const train = trainAll.slice(0, valCut);
    const val = trainAll.slice(valCut);
    const model = await fitNet(train);
    const vp = predictRows(model, val);
    // threshold picked on validation only (never on the test slice)
    let bestTh = 0.5;
    let bestAvg = -Infinity;
    for (const th of [...new Set(vp.map(p => Number(p.toFixed(3))))].sort((a, b) => a - b)) {
      const kept = val.filter((_, i) => vp[i] >= th);
      if (kept.length < Math.max(20, val.length * 0.25)) continue;
      const avg = kept.reduce((s, r) => s + r.pnl, 0) / kept.length;
      if (avg > bestAvg) { bestAvg = avg; bestTh = th; }
    }
    const tp = predictRows(model, test);
    foldAucs.push(auc(tp, test.map(r => r.y)));
    chosen.push(bestTh);
    test.forEach((r, i) => { oosRows.push(r); oosProbs.push(tp[i]); });
    model.dispose();
    process.stdout.write(`  fold ${k + 1}/${folds}: train ${train.length} val ${val.length} test ${test.length} AUC ${foldAucs[k].toFixed(3)} th ${bestTh.toFixed(3)}\n`);
  }
  // apply each fold's own validation threshold to its test rows
  let idx = 0;
  const kept = [];
  for (let k = 0; k < folds; k++) {
    const trainEnd = firstTrain + k * step;
    const testEnd = k === folds - 1 ? sorted.length : trainEnd + step;
    const n = testEnd - trainEnd;
    for (let j = 0; j < n; j++, idx++) if (oosProbs[idx] >= chosen[k]) kept.push(oosRows[idx]);
  }
  const overallAuc = auc(oosProbs, oosRows.map(r => r.y));
  // fixed-quantile views are threshold-free and easier to trust
  const order = oosProbs.map((p, i) => i).sort((a, b) => oosProbs[b] - oosProbs[a]);
  const top = (f) => stats(order.slice(0, Math.max(1, Math.floor(order.length * f))).map(i => oosRows[i]));
  return { overallAuc, foldAucs, base: stats(oosRows), kept: stats(kept), top50: top(0.5), top30: top(0.3), top15: top(0.15) };
}

function printResult(name, r) {
  console.log(`\n=== ${name} ===`);
  const line = (label, s) => console.log(`${label.padEnd(26)} n=${String(s.n).padEnd(6)} win ${pct(s.win).padEnd(7)} avg ${s.avg.toFixed(3)}%  total ${s.sum.toFixed(1)}%`);
  line('No filter (baseline)', r.base);
  line('Filter @ validated th', r.kept);
  line('Top 50% by model', r.top50);
  line('Top 30% by model', r.top30);
  line('Top 15% by model', r.top15);
  console.log(`Out-of-sample AUC ${r.overallAuc.toFixed(3)} (0.50 = coin flip) | per fold ${r.foldAucs.map(a => a.toFixed(2)).join(', ')}`);
}

async function runSlow(ai, symbols, slowTfs, gate, save) {
  const days = Number(arg('days', 365));
  const sl = Number(arg('sl', 3));
  const tp = Number(arg('tp', 6));
  const holdH = Number(arg('hold', 72));
  const stride = Number(arg('stride', 1));
  console.log(`[WF-SLOW] ${symbols.length} symbols, ${days}d of 1h bars, entries ${slowTfs.join('/')}, SL ${sl}% TP ${tp}%, max hold ${holdH}h, fees 0.10% round trip`);
  const hist = {};
  for (const s of symbols) {
    process.stdout.write(`[WF-SLOW] fetching ${s} ... `);
    hist[s] = await fetchHistory(s, days, '1h');
    console.log(`${hist[s].length} x 1h`);
  }
  let saved = [];
  for (const name of slowTfs) {
    let rows = [];
    for (const s of symbols) {
      if (hist[s].length < 400) continue;
      rows = rows.concat(await collectSlow(ai, s, hist[s], name, sl, tp, name === '4h' ? 1 : stride, gate, holdH * 3600000));
    }
    console.log(`\n[WF-SLOW] ${name} entries: ${rows.length} simulated trades`);
    const reasons = {};
    rows.forEach(r => { reasons[r.reason] = (reasons[r.reason] || 0) + 1; });
    console.log('[WF-SLOW] exits', reasons);
    const all = stats(rows);
    const opp = rows.filter(r => r.pnlOpp != null);
    const oppAvg = opp.length ? opp.reduce((a, r) => a + r.pnlOpp, 0) / opp.length : 0;
    const oppWin = opp.length ? opp.filter(r => r.pnlOpp > 0).length / opp.length : 0;
    console.log(`[WF-SLOW] SIGNAL side : win ${pct(all.win)} avg ${all.avg.toFixed(3)}% (gross ${(all.avg + 0.10).toFixed(3)}%) total ${all.sum.toFixed(0)}%`);
    console.log(`[WF-SLOW] OPPOSITE side: win ${pct(oppWin)} avg ${oppAvg.toFixed(3)}%  <- if signals had edge, the signal side should clearly beat this`);
    for (const sd of ['LONG', 'SHORT']) {
      const st = stats(rows.filter(r => r.side === sd));
      console.log(`[WF-SLOW] ${sd} n=${st.n} win ${pct(st.win)} avg ${st.avg.toFixed(3)}%`);
    }
    // by calendar half to see whether it is stable over time
    const sorted = [...rows].sort((a, b) => a.t - b.t);
    const half = Math.floor(sorted.length / 2);
    const h1 = stats(sorted.slice(0, half));
    const h2 = stats(sorted.slice(half));
    console.log(`[WF-SLOW] first half n=${h1.n} win ${pct(h1.win)} avg ${h1.avg.toFixed(3)}% | second half n=${h2.n} win ${pct(h2.win)} avg ${h2.avg.toFixed(3)}%`);
    if (rows.length >= 200) {
      const wf = await walkForward(rows);
      printResult(`${name} entries walk-forward (out-of-sample only)`, wf);
    } else {
      console.log('[WF-SLOW] not enough rows for walk-forward');
    }
    saved = saved.concat(rows);
  }
  if (save && saved.length) {
    const meta = new MetaFilter();
    await meta.init();
    meta.addRows(saved);
    const rep = await meta.retrain();
    console.log('[WF-SLOW] promotion result:', rep.status, '-', rep.reason);
  }
}

async function main() {
  const days = Number(arg('days', 45));
  const tfs = String(arg('tf', '5m,15m')).split(',');
  const symbols = String(arg('symbols', DEFAULT_SYMBOLS.join(','))).split(',');
  const stride = Number(arg('stride', 3));
  const sl = Number(arg('sl', 1.5));
  const tp = Number(arg('tp', 3.5));
  const save = !!arg('save', false);
  const gate = { minConf: Number(arg('minconf', 50)), minOpp: Number(arg('minopp', 45)), requireMtf: !!arg('mtf', false) };

  console.log(`[WF] ${symbols.length} symbols, ${days}d, tf ${tfs.join('/')}, SL ${sl}% TP ${tp}%, fees ${(4 * FEE * 100 / 2).toFixed(2)}% round trip`);
  const ai = new AIBrain({});
  await ai.ready();
  ai.nnReady = false;

  const slowTfs = tfs.filter(t => t === '1h' || t === '4h');
  const fastTfs = tfs.filter(t => t !== '1h' && t !== '4h');
  if (slowTfs.length) await runSlow(ai, symbols, slowTfs, gate, save);
  if (!fastTfs.length) { tf.disposeVariables(); return; }
  tfs.length = 0; tfs.push(...fastTfs);
  const history = {};
  for (const s of symbols) {
    process.stdout.write(`[WF] fetching ${s} ... `);
    history[s] = await fetchHistory(s, days);
    console.log(`${history[s].length} x 5m`);
  }

  const results = {};
  let allSim = [];
  for (const tfName of tfs) {
    let rows = [];
    for (const s of symbols) {
      if (history[s].length < 1500) continue;
      const r = await collect(ai, s, history[s], tfName, sl, tp, stride, gate);
      rows = rows.concat(r);
    }
    console.log(`\n[WF] ${tfName}: ${rows.length} simulated trades`);
    const reasons = {};
    rows.forEach(r => { reasons[r.reason] = (reasons[r.reason] || 0) + 1; });
    console.log('[WF] exits', reasons);
    const bySide = { LONG: stats(rows.filter(r => r.side === 'LONG')), SHORT: stats(rows.filter(r => r.side === 'SHORT')) };
    console.log(`[WF] LONG  n=${bySide.LONG.n} win ${pct(bySide.LONG.win)} avg ${bySide.LONG.avg.toFixed(3)}%`);
    console.log(`[WF] SHORT n=${bySide.SHORT.n} win ${pct(bySide.SHORT.win)} avg ${bySide.SHORT.avg.toFixed(3)}%`);
    if (rows.length < 200) { console.log('[WF] not enough rows for walk-forward'); continue; }
    results[tfName] = await walkForward(rows);
    printResult(`${tfName} walk-forward (out-of-sample only)`, results[tfName]);
    if (tfName === tfs[0] || !allSim.length) allSim = rows;
  }

  if (save && allSim.length) {
    const meta = new MetaFilter();
    await meta.init();
    meta.addRows(allSim);
    console.log(`\n[WF] saved ${allSim.length} rows to meta dataset (total ${meta.dataset.length}); running champion/challenger...`);
    const rep = await meta.retrain();
    console.log('[WF] promotion result:', rep.status, '-', rep.reason);
  }
  tf.disposeVariables();
}

main().catch(err => { console.error('[WF] failed:', err); process.exit(1); });
