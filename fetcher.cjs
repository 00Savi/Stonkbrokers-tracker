const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

// The dashboard fetches /data.json. Vite serves that out of public/ during dev
// and copies it into the build output on `vite build`; GitHub Pages serves the
// build output in docs/. Nothing rebuilds docs/ on a schedule, so an hourly job
// that only wrote public/ would leave the live site frozen until someone ran a
// build by hand. Write both, and commit both.
//
// public/ is canonical: it is the copy the next `vite build` reads, and the one
// previousData is carried forward from.
const DATA_CANONICAL = path.join(__dirname, "public", "data.json");
const DATA_MIRRORS = [path.join(__dirname, "docs", "data.json")];

function readPreviousData() {
  for (const file of [DATA_CANONICAL, ...DATA_MIRRORS]) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      console.warn(`[warn] could not parse ${file}, trying next: ${e.message}`);
    }
  }
  return {};
}

function writeData(payload) {
  const json = JSON.stringify(payload, null, 2);
  fs.mkdirSync(path.dirname(DATA_CANONICAL), { recursive: true });
  fs.writeFileSync(DATA_CANONICAL, json);
  const written = [DATA_CANONICAL];
  for (const file of DATA_MIRRORS) {
    // Only refresh a mirror that already exists. Creating docs/ here would
    // hand Pages a directory with a data file and no index.html.
    if (fs.existsSync(path.dirname(file))) {
      fs.writeFileSync(file, json);
      written.push(file);
    }
  }
  return written.map((f) => path.relative(__dirname, f));
}

// One UTC day of priced StonkBroker TBA contents. Later hours the same day
// keep the first close. A failed scan leaves the series untouched.
async function stampStonkAnvilValue(finalJson, previousData) {
  const stonk = finalJson.projects?.stonk;
  if (!stonk) return;
  const previous = previousData.projects?.stonk?.anvilValue;
  const today = new Date().toISOString().slice(0, 10);
  if (Array.isArray(previous?.dates) && previous.dates.includes(today)) {
    stonk.anvilValue = previous;
    console.log(`  anvil value already stamped ${today}`);
    return;
  }
  const esbuild = require("esbuild");
  const outfile = path.join(__dirname, "node_modules", ".cache", "anvil-value.cjs");
  await esbuild.build({
    entryPoints: [path.join(__dirname, "scripts", "anvilValueEntry.js")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "error",
  });
  delete require.cache[outfile];
  const { snapshotStonkAnvil } = require(outfile);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25 * 60 * 1000);
  try {
    stonk.anvilValue = await snapshotStonkAnvil(finalJson, {
      previous,
      signal: controller.signal,
      log: (line) => console.log(`  anvil value: ${line}`),
    });
    const last = stonk.anvilValue.dates.length - 1;
    console.log(
      `  anvil value ${stonk.anvilValue.dates[last]}: $${stonk.anvilValue.usd[last]}` +
      ` across ${stonk.anvilValue.nfts[last]} NFTs`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function snapshotRoi(s) {
  if (Number(s?.roi) > 0) return true;
  return Array.isArray(s?.tiers) && s.tiers.some((t) => Number(t.roi) > 0);
}

function snapshotRoiValue(s) {
  if (Number(s?.roi) > 0) return Number(s.roi);
  const t = (s?.tiers || []).find((x) => Number(x.roi) > 0);
  return t ? Number(t.roi) : 0;
}

/**
 * Drop placeholder prices (the old 0.03 DexScreener miss) and the leading
 * all-zero ROI row that a first successful run used to stamp when yield was
 * still empty. Card Wall's genuinely-zero series is kept: we only strip
 * leading zeros when a later row has real ROI.
 *
 * Also collapse same-date rows (local vs UTC jobs used to stamp 9/6 and 9/7
 * for the same hour) and drop floor-derivation spikes: token price barely
 * moved but ROI jumped 4× because a 0.003 ETH placeholder replaced the listing.
 */
function sanitizeDailySnapshots(snaps, livePrice) {
  if (!Array.isArray(snaps) || !snaps.length) return Array.isArray(snaps) ? snaps : [];
  const byDate = new Map();
  for (const s of snaps) {
    if (!s?.date && !s?.timestamp) continue;
    const iso = s.timestamp ? dates.utcIsoFromTs(s.timestamp) : dates.dateKey(s.date);
    if (!iso) continue;
    byDate.set(iso, { ...s, date: iso });
  }
  let out = [...byDate.values()].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  out = out.filter((s) => {
    const px = Number(s.tokenPriceUsd);
    if (px === 0.03 && livePrice > 0 && Math.abs(livePrice - 0.03) / livePrice > 0.5) return false;
    return true;
  });
  // Do not drop rows whose ROI is 4× the latest. Realized yield actually
  // moved that much in the first weeks; the filter ate 8/20–8/25 of STONK
  // and left the yield chart starting on 8/26. A leading day that already
  // has a real token price is the project's start, and it stays.
  if (out.some(snapshotRoi)) {
    while (out.length && !snapshotRoi(out[0]) && !(Number(out[0].tokenPriceUsd) > 0 && Number(out[0].tokenPriceUsd) !== 0.03)) {
      out.shift();
    }
  }
  return out;
}

function mdSnapKey(label) {
  return dates.dateKey(label);
}

function overlayDailyStreams(snaps, revenue, extraDates) {
  if (!Array.isArray(snaps) || !revenue) return snaps;
  const dates = (revenue.dailyDates && revenue.dailyDates.length)
    ? revenue.dailyDates
    : (extraDates || []);
  if (dates.length && !(revenue.dailyDates && revenue.dailyDates.length)) {
    revenue.dailyDates = dates;
  }
  const idx = new Map(dates.map((d, i) => [mdSnapKey(d), i]));
  for (const s of snaps) {
    const j = idx.get(mdSnapKey(s.date));
    if (j == null) continue;
    s.revAmm = Number(revenue.dailyAmm?.[j]) || 0;
    s.revDex = Number(revenue.dailyDex?.[j]) || 0;
    s.revBox = Number(revenue.dailySecurityBox?.[j]) || 0;
    s.revVolume = Number(revenue.dailyLaunchpad?.[j]) || 0;
    s.revTax = Number(revenue.dailyBondingTax?.[j]) || 0;
    s.revSmartLp = Number(revenue.dailySmartLp?.[j]) || 0;
    s.revBooster = Number(revenue.dailyBooster?.[j]) || 0;
    s.revSmartLpGross = Number(revenue.dailySmartLpGross?.[j]) || 0;
    s.revPairTokens = Number(revenue.dailyPairTokens?.[j]) || 0;
    s.revPairTokensGross = Number(revenue.dailyPairTokensGross?.[j]) || 0;
    s.revBooks = Number(revenue.dailyBooks?.[j]) || 0;
  }
  overlaySmartLpDaily(snaps, revenue);
  overlayPairDaily(snaps, revenue);
  overlayHistoryStreams(snaps, revenue);
  return snaps;
}

function overlaySmartLpDaily(snaps, revenue) {
  const slDates = revenue?.smartLp?.dailyDates || [];
  const daily = revenue?.dailySmartLp || [];
  if (!slDates.length || !daily.length) return snaps;
  const idx = new Map(slDates.map((d, i) => [mdSnapKey(d), i]));
  for (const s of snaps) {
    const j = idx.get(mdSnapKey(s.date));
    if (j == null) continue;
    s.revSmartLp = Number(daily[j]) || 0;
    s.revSmartLpGross = Number(revenue.dailySmartLpGross?.[j]) || 0;
  }
  return snaps;
}

function overlayPairDaily(snaps, revenue) {
  const dates = revenue?.pairTokens?.dailyDates || [];
  const daily = revenue?.dailyPairTokens || [];
  if (!dates.length || !daily.length) return snaps;
  const idx = new Map(dates.map((d, i) => [mdSnapKey(d), i]));
  for (const s of snaps) {
    const j = idx.get(mdSnapKey(s.date));
    if (j == null) continue;
    s.revPairTokens = Number(daily[j]) || 0;
    s.revPairTokensGross = Number(revenue.dailyPairTokensGross?.[j]) || 0;
  }
  return snaps;
}

function overlayHistoryStreams(snaps, revenue) {
  const histDates = revenue.historyDates || [];
  if (!histDates.length) return snaps;
  const today = dates.utcIso();
  const idx = new Map(histDates.map((d, i) => [mdSnapKey(d), i]));
  const pick = (arr, j) => {
    const n = Number(arr?.[j]);
    return Number.isFinite(n) ? n : null;
  };
  for (const s of snaps) {
    if (mdSnapKey(s.date) === today) continue;
    const j = idx.get(mdSnapKey(s.date));
    if (j == null) continue;
    const fill = (field, arr) => {
      const v = pick(arr, j);
      // A remote 0 is "not printed yet", not a quiet day — keep the live walk.
      if (v != null && !(v === 0 && Number(s[field]) > 0)) s[field] = v;
    };
    fill("revAmm", revenue.historyAmm || revenue.historyTotalUsd);
    fill("revDex", revenue.historyDex);
    fill("revBox", revenue.historyBox);
    fill("revVolume", revenue.historyVolume);
    fill("revTax", revenue.historyTax);
    fill("revBooster", revenue.historyBooster);
    // Smart LP snapshots stay on the live FeesCollected walk. History from
    // /revenue/daily has been dropping recent days as $0, which used to freeze
    // the skim tile after midnight.
  }
  return snaps;
}

function tvlByMode(vaults) {
  const o = { tvlFr: 0, tvlBb: 0, tvlAsk: 0 };
  for (const v of vaults || []) {
    const usd = Number(v.tvlUsd) || 0;
    if (v.mode === 0) o.tvlFr += usd;
    else if (v.mode === 1) o.tvlBb += usd;
    else if (v.mode === 2) o.tvlAsk += usd;
  }
  return o;
}

const LIVE_TODAY_STREAMS = [
  ["dailyAmm", "historyAmm"],
  ["dailySecurityBox", "historyBox"],
  ["dailyDex", "historyDex"],
  ["dailyLaunchpad", "historyVolume"],
  ["dailyBondingTax", "historyTax"],
  ["dailyBooster", "historyBooster"],
  ["dailySmartLp", "historySmartLp"],
  ["dailyPairTokens", "historyPairTokens"],
  ["dailyBooks", "historyBooks"],
];

/**
 * Stamp the live 7-day walk into history. Today always updates so each fetch
 * fills the in-progress bar. Older days in the window only fill when history
 * is still a placeholder 0 — otherwise gg-index midnight rollover erases AMM
 * the moment the day is no longer "today".
 */
function mergeLiveTodayHistory(revenue) {
  const today = dates.utcIso();
  const dailyDates = [...(revenue.dailyDates || [])];
  const n = Math.max(
    dailyDates.length,
    (revenue.dailyAmm || []).length,
    (revenue.dailySmartLp || []).length,
    (revenue.dailyPairTokens || []).length,
  );
  if (!n) return;
  if (!dailyDates.length) {
    const start = dates.utcMidnightSec() - (n - 1) * 86400;
    for (let i = 0; i < n; i++) dailyDates.push(dates.utcIsoFromTs(start + i * 86400));
    revenue.dailyDates = dailyDates;
  }
  const histDates = revenue?.historyDates || [];
  if (!histDates.length) return;
  const byIso = new Map(histDates.map((d, i) => [isoFromMdLabel(d) || d, i]));

  for (let slot = 0; slot < n; slot++) {
    const day = isoFromMdLabel(dailyDates[slot]) || dailyDates[slot];
    if (!day) continue;
    let idx = byIso.get(day);
    if (idx == null) {
      idx = histDates.length;
      histDates.push(day);
      byIso.set(day, idx);
      revenue.historyDates = histDates;
    }
    const isToday = day === today;
    for (const [dailyKey, histKey] of LIVE_TODAY_STREAMS) {
      const v = Number(revenue[dailyKey]?.[slot]);
      if (!Number.isFinite(v)) continue;
      if (!Array.isArray(revenue[histKey])) revenue[histKey] = histDates.map(() => 0);
      while (revenue[histKey].length < histDates.length) revenue[histKey].push(0);
      const prev = Number(revenue[histKey][idx]);
      // Tax is the live pad walk. gg-index used to book Nightshades 99%
      // anti-snipe as protocol tax; allow the walk (including 0) to replace
      // that for any day still in the 7-day window.
      const taxWalk = dailyKey === "dailyBondingTax";
      if (isToday || taxWalk || !(prev > 0)) revenue[histKey][idx] = +v.toFixed(2);
    }
  }
}

function snapshotLaunchpad(rb) {
  if (!rb) return null;
  return {
    dailyDates: [...(rb.dailyDates || [])],
    dailyBondingTax: [...(rb.dailyBondingTax || [])],
    dailyLaunchpad: [...(rb.dailyLaunchpad || [])],
    dailyBooster: [...(rb.dailyBooster || [])],
    bondingFeesUsd: rb.bondingFeesUsd || 0,
    bondingVolumeUsd: rb.bondingVolumeUsd || 0,
    launchpadUsd: rb.launchpadUsd || 0,
    launchCreateUsd: rb.launchCreateUsd || 0,
    boosterUsd: rb.boosterUsd || 0,
  };
}

/** Keep live snipe/curve tax when AMM yield is carried from a previous run. */
function applyLaunchpadSnapshot(revenue, snap) {
  if (!revenue || !snap) return;
  const start = yieldWindowStartSec();
  const days = [];
  for (let i = 0; i < YIELD_LOOKBACK_DAYS; i++) {
    days.push(dates.utcIsoFromTs(start + i * 86400));
  }
  const oldDays = (revenue.dailyDates || []).map((d) => dates.dateKey(d) || d);
  const remap = (arr) => days.map((d) => {
    const j = oldDays.indexOf(d);
    return j >= 0 ? Number(arr?.[j]) || 0 : 0;
  });
  revenue.dailyAmm = remap(revenue.dailyAmm);
  revenue.dailySecurityBox = remap(revenue.dailySecurityBox);
  revenue.dailyDex = remap(revenue.dailyDex);
  if (Array.isArray(revenue.dailyDexReward)) revenue.dailyDexReward = remap(revenue.dailyDexReward);
  if (Array.isArray(revenue.dailyDexVolume)) revenue.dailyDexVolume = remap(revenue.dailyDexVolume);
  revenue.dailySmartLp = remap(revenue.dailySmartLp);
  if (Array.isArray(revenue.dailySmartLpGross)) {
    revenue.dailySmartLpGross = remap(revenue.dailySmartLpGross);
  }
  const snapDays = (snap.dailyDates || []).map((d) => dates.dateKey(d) || d);
  const at = (arr, d) => {
    const j = snapDays.indexOf(d);
    return j >= 0 ? Number(arr?.[j]) || 0 : 0;
  };
  revenue.dailyDates = days;
  revenue.dailyBondingTax = days.map((d) => at(snap.dailyBondingTax, d));
  revenue.dailyLaunchpad = days.map((d) => at(snap.dailyLaunchpad, d));
  revenue.dailyBooster = days.map((d) => at(snap.dailyBooster, d));
  revenue.bondingFeesUsd = Number(snap.bondingFeesUsd) || 0;
  revenue.bondingVolumeUsd = Number(snap.bondingVolumeUsd) || 0;
  revenue.launchpadUsd = Number(snap.launchpadUsd) || 0;
  revenue.launchCreateUsd = Number(snap.launchCreateUsd) || 0;
  revenue.boosterUsd = Number(snap.boosterUsd) || 0;
  const sum = (arr) => (arr || []).reduce((s, v) => s + (Number(v) || 0), 0);
  if (Array.isArray(revenue.dailyDexReward)) revenue.dexRewardUsd = sum(revenue.dailyDexReward);
  if (Array.isArray(revenue.dailyDexVolume)) revenue.dexVolumeUsd = sum(revenue.dailyDexVolume);
}

/** A carried 7-day tier window stays on the day the walk last succeeded. */
function slideTierWindow(tiers) {
  const days = [];
  const start = yieldWindowStartSec();
  for (let i = 0; i < YIELD_LOOKBACK_DAYS; i++) {
    days.push(dates.utcIsoFromTs(start + i * 86400));
  }
  return (tiers || []).map((t) => {
    const old = (t.dailyDates || []).map((d) => dates.dateKey(d) || d);
    if (old.length < 2 || old.length > YIELD_LOOKBACK_DAYS + 1) return t;
    return {
      ...t,
      dailyDates: days,
      dailyYields: days.map((d) => {
        const j = old.indexOf(dates.dateKey(d));
        return j >= 0 ? Number(t.dailyYields?.[j]) || 0 : 0;
      }),
    };
  });
}

function applySmartLp(revenueBreakdown, smart) {
  if (!smart) return;
  revenueBreakdown.smartLpUsd = smart.protocolFees7dUsd || 0;
  if (Array.isArray(smart.daily)) revenueBreakdown.dailySmartLp = smart.daily;
  if (Array.isArray(smart.dailyGross)) revenueBreakdown.dailySmartLpGross = smart.dailyGross;
  const n = (smart.daily || []).length;
  const slDates = n
    ? Array.from({ length: n }, (_, i) => dates.utcIsoFromTs(dates.utcMidnightSec() - (n - 1 - i) * 86400))
    : [];
  revenueBreakdown.smartLp = {
    vaults: smart.vaults || [],
    totalTvlUsd: smart.totalTvlUsd || 0,
    fees7dUsd: smart.fees7dUsd || 0,
    protocolFees7dUsd: smart.protocolFees7dUsd || 0,
    dailyDates: slDates,
    feeSplit: smart.feeSplit,
    site: smart.site,
    feeRecipientA: smart.feeRecipientA,
    feeRecipientB: smart.feeRecipientB,
    perfFeeBps: smart.perfFeeBps,
  };
}

function carrySmartLp(revenueBreakdown, prevRevenue, smart) {
  const prev = prevRevenue?.smartLp;
  const prevVaults = Array.isArray(prev?.vaults) ? prev.vaults : [];
  const nextVaults = Array.isArray(smart?.vaults) ? smart.vaults : [];
  if (nextVaults.length) {
    const tvl = Number(smart.totalTvlUsd) || 0;
    if (!(tvl > 0) && Number(prev?.totalTvlUsd) > 0) {
      console.warn(`[warn] smart LP TVL came back 0 with ${nextVaults.length} vaults; keeping previous $${Number(prev.totalTvlUsd).toFixed(0)}`);
      applySmartLp(revenueBreakdown, { ...smart, totalTvlUsd: prev.totalTvlUsd });
      return;
    }
    applySmartLp(revenueBreakdown, smart);
    return;
  }
  if (prevVaults.length) {
    console.warn(`[warn] smart LP returned ${nextVaults.length} vaults; keeping previous ${prevVaults.length}`);
    applySmartLp(revenueBreakdown, {
      ...prev,
      protocolFees7dUsd: prevRevenue.smartLpUsd || prev.protocolFees7dUsd,
      daily: prevRevenue.dailySmartLp,
      dailyGross: prevRevenue.dailySmartLpGross,
    });
    return;
  }
  if (smart) applySmartLp(revenueBreakdown, smart);
}

function applyPairTokens(revenueBreakdown, book) {
  if (!book) return;
  revenueBreakdown.pairTokenUsd = book.protocolFees7dUsd || 0;
  if (Array.isArray(book.daily)) revenueBreakdown.dailyPairTokens = book.daily;
  if (Array.isArray(book.dailyGross)) revenueBreakdown.dailyPairTokensGross = book.dailyGross;
  revenueBreakdown.pairTokens = {
    pairs: book.pairs || [],
    count: book.count || (book.pairs || []).length,
    totalTvlUsd: book.totalTvlUsd || 0,
    fees7dUsd: book.fees7dUsd || 0,
    protocolFees7dUsd: book.protocolFees7dUsd || 0,
    dailyDates: book.dailyDates || [],
    protocolFeeBps: book.protocolFeeBps,
    feeSplit: book.feeSplit,
    site: book.site,
  };
}

function applyClockIn(revenueBreakdown, book) {
  if (!book || !(book.rounds > 0)) return;
  revenueBreakdown.clockIn = {
    engine: book.engine,
    retiredEngine: book.retiredEngine || "",
    site: book.site,
    rounds: book.rounds,
    ethDistributed: book.ethDistributed,
    ethPerEngineWeight: book.ethPerEngineWeight,
    ethUsd: book.ethUsd,
    ethPot: book.ethPot,
    minDropEth: book.minDropEth,
    currentRound: book.currentRound,
    assets: book.assets || [],
    menu: book.menu || [],
    history: book.history || [],
    recent: book.recent || [],
  };
}

function carryClockIn(revenueBreakdown, prevRevenue, book) {
  if (book && book.ok !== false && book.rounds > 0) {
    applyClockIn(revenueBreakdown, book);
    return;
  }
  if (prevRevenue?.clockIn?.rounds > 0) {
    console.warn("[warn] clock in rounds missing; keeping previous book");
    revenueBreakdown.clockIn = prevRevenue.clockIn;
  }
}

function carryPairTokens(revenueBreakdown, prevRevenue, book) {
  const prev = prevRevenue?.pairTokens;
  const prevPairs = Array.isArray(prev?.pairs) ? prev.pairs : [];
  const nextPairs = Array.isArray(book?.pairs) ? book.pairs : [];
  if (nextPairs.length && book.feeWalkOk !== false) {
    applyPairTokens(revenueBreakdown, book);
    return;
  }
  if (prevPairs.length) {
    console.warn(`[warn] pair tokens returned ${nextPairs.length} pairs; keeping previous ${prevPairs.length}`);
    applyPairTokens(revenueBreakdown, {
      ...prev,
      pairs: prev.pairs,
      count: prev.count || prevPairs.length,
      protocolFees7dUsd: prevRevenue.pairTokenUsd || prev.protocolFees7dUsd,
      fees7dUsd: prev.fees7dUsd,
      totalTvlUsd: prev.totalTvlUsd,
      daily: prevRevenue.dailyPairTokens,
      dailyGross: prevRevenue.dailyPairTokensGross,
      dailyDates: prev.dailyDates,
    });
    return;
  }
  if (book) applyPairTokens(revenueBreakdown, book);
}

function carrySnapshotTvl(extra, snaps, todayStr) {
  const tvl = Number(extra?.smartLpTvl) || 0;
  if (tvl > 0) return extra;
  const today = dates.dateKey(todayStr);
  const prev = [...(snaps || [])].reverse().find((s) => dates.dateKey(s.date) !== today && Number(s.smartLpTvl) > 0);
  if (!prev) return extra;
  extra.smartLpTvl = prev.smartLpTvl;
  if (!(Number(extra.tvlFr) > 0)) extra.tvlFr = prev.tvlFr;
  if (!(Number(extra.tvlBb) > 0)) extra.tvlBb = prev.tvlBb;
  if (!(Number(extra.tvlAsk) > 0)) extra.tvlAsk = prev.tvlAsk;
  return extra;
}

function stampLiveSnapshot(snaps, todayStr, extra) {
  if (!Array.isArray(snaps) || !snaps.length) return snaps;
  const last = snaps[snaps.length - 1];
  if (!last || dates.dateKey(last.date) !== dates.dateKey(todayStr)) return snaps;
  last.date = dates.dateKey(todayStr);
  Object.assign(last, extra);
  return snaps;
}

const CHAIN_ID = 4663;
const EXPLORER_API = "https://api.blockscout.com/v2/api";
const BLOCKSCOUT_KEY = process.env.BLOCKSCOUT_API_KEY || "";

// Live chain walk. The page annualizes 7D / 30D / quarter from the daily book
// (tier yields plus revenue history), so widening this walk only refreshes
// the latest week of that book. Card Wall rain uses RAIN_LOOKBACK_DAYS
// because slabs arrive in bursts a 7-day walk will miss.
const YIELD_LOOKBACK_DAYS = 7;
const RAIN_LOOKBACK_DAYS = 30;

// gg-index: the self-hosted indexer that replaces the metered calls.
//
// Two different jobs, and which one serves a given read is not arbitrary:
//
//   lib/chain.cjs  -> anything the chain answers directly (supply, balances,
//                     logs). Free, unmetered, no dependency on our own uptime.
//   lib/ggindex    -> anything that requires an INDEX. A holder count cannot be
//                     read from the chain at all -- it only has Transfer
//                     events, so the count has to be produced by replaying and
//                     folding them. Same for activation and reward aggregates.
//                     Native ETH daily inflows belong here too once native:flows
//                     is current; it cannot backfill pruned node state.
//
// Set GG_INDEX_URL to point at a different deployment.
const { GgIndex } = require("./lib/ggindex.cjs");
const { Rpc, TOPIC, addrTopic, decodeUint, decodeAddr, encodeUint, topicAddr } = require("./lib/rpc.cjs");
const { fetchLogsWithTimestamps, erc20Transfers } = require("./lib/chain.cjs");
const { scoreFromPositions, scoreTape } = require("./lib/underwater.cjs");
const { BlockTime } = require("./lib/blocktime.cjs");
const { buildSpecialProject, isSpecial } = require("./lib/specials.cjs");
const yieldDays = require("./lib/yieldDays.cjs");
const vaultFlow = require("./lib/vaultFlow.cjs");
const { fetchSmartLps, fromGgIndex, USDG } = require("./lib/smartLp.cjs");
const { fetchPairTokens } = require("./lib/pairTokens.cjs");
const { fetchClockIn, INTERN_ENGINE, INTERN_ENGINE_V3 } = require("./lib/clockIn.cjs");
const { fetchMutualFun } = require("./lib/mutualFun.cjs");
const { countNftHolders, countTokenHolders } = require("./lib/holders.cjs");
const { fetchMoodCollector } = require("./lib/moodsCollector.cjs");
const dates = require("./lib/dates.cjs");
const { fetchNight } = require("./lib/night.cjs");
const priceDays = require("./lib/priceDays.cjs");
const { foldOnboarding, emptySummary, keepOnboardingHistory } = require("./lib/onboarding.cjs");
const { fetchGachaRevenue, warmGachaLogs } = require("./lib/gacha.cjs");
const { fetchCardwallRain } = require("./lib/cardwallRain.cjs");
const { walkAmmFlow, mergeAmmFlow } = require("./lib/ammFlow.cjs");
const {
  fetchTraderBooks,
  applyBooksShareToStonk,
  applyBooksRevenueToMancer,
} = require("./lib/traderBooks.cjs");

const gg = new GgIndex();
const rpc = new Rpc();

// Block number -> timestamp, shared across every project because it describes
// the chain rather than a contract. Loaded from cache/blocktime.json and
// extended as the chain grows; see lib/blocktime.cjs for why interpolation is
// used instead of reading a block per log.
const blockTime = new BlockTime().load();

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function withRetries(fn, attempts, label) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.warn(`[warn] ${label} attempt ${i + 1}/${attempts}: ${e.message}`);
      await sleep(2000 * (i + 1) * (i + 1));
    }
  }
  throw lastErr;
}

const TOKEN_TICKERS = {
  "0xe934e36a439c94017b64a3fece66af12099abf50": "STONK", 
  "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9": "AAPL",
  "0x12f190a9f9d7d37a250758b26824b97ce941bf54": "AMZN",
  "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec": "NVDA",
  "0x411efb0e7f985935daec3d4c3ebaea0d0ad7d89f": "SLV",
  "0xe93237c50d904957cf27e7b1133b510c669c2e74": "MSFT",
  "0x4ea005168d7f09a7a0ba9d1def21a479950e44c2": "COST",
  "0xd917b029c761d264c6a312bbbcda868658ef86a6": "USAR",
  "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea": "SPCX",
  "0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3": "GOOGL",
  "0x05b37fb53a299a1b874a619e1c4c404d52c36f4c": "RDDT",
  "0x1b0e319c6a659f002271b69db8a7df2f911c153e": "GME",
  "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344": "USO",
  "0xc72f232a6869e6cf34dc06129affd07f8a2a246a": "MANCER", 
  "0xe3fa12da7fa026b21817f16622e8ae48fa785166": "YARD",
  "0xb03058b8a39f3967df08d833682c1c99b29821b1": "WALL",
  "0x39dbed3a2bd333467115de45665cc57f813c4571": "PONS",
  "0x85a574f2ff0795685f58d1d7b0d4b51f148ac489": "PRINTER",
  "0x5aed379a72bd2533371d153135c47d5eb61babc8": "STRIKE",
  "0x8d6ff05c40899bfbc618e203052a8cd02d0e9581": "RESERVE",
  "0x93a887beda77a9e2f6d6ed0c9742f04ccebc8833": "COAT",
  "0xd6b619a75667cfcc827a3b9b75d807d98b5456d2": "GHOSTS",
  "0xe4bef9d0845a13bd39c57c7ee4463ff5d0cc20b6": "ZOMBIES",
  "0xb6062468073a43c79cd7fd07fbe496da9ef544c3": "KNIGHTS",
  "0x4ffefdfefc16daac253140125f50d8be9baffa52": "WATCHERS"
};

const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const ANT = "0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373";
const LP_LOCKER = "0xa6bff814fc8ee3e1f134c767d384d0d9d94147c8";
const LAUNCH_FEE_ROUTER = "0x74f161cfd4035be8f1606e6604a34548c89447a5";
const LAUNCHER_FACTORY = "0x80a77001456bc986083678f9a112b1ec2aa07281";
const LEGACY_LAUNCHPAD = "0xeca5726dae1e53365c37ffc02369d947a91d71f9";
// SafeBuy / SafeSell on StonkSafeLaunchpadV2 — keccak of the 7-arg signatures.
const SAFE_BUY_TOPIC = "0xba22b06917da96d20a8f4f80d45cbdaaf3294856de78268558edcce22e4298df";
const SAFE_SELL_TOPIC = "0x2de6d6d1573ee69658d3daae2e752379e6eb0676622a5ade2812088d7cb56581";
// Nightshades / Special Project civ pad. Different event layout from V2:
// indexed (id, buyer), data (quoteIn, taxPaid, netQuote, tokensOut).
const CIV_BUY_TOPIC = "0x8eabef5bff7d4e7ca4c2c908d2aaf985e647a5009b534a12c423ab7e37a42c86";
const NIGHTSHADES_PAD = "0xca389585c4940b107d49af4a37ad259c5fb69081";
// Clock-In StockBooster pot. Nightshades anti-snipe tax sends 13.33% here
// directly from the civ pad; Mancer DEX routing sends 25%. The Night vault
// does not pay this — it is strike inventory, not a booster hop.
const STOCK_BOOSTER = "0xe998257f8bc38e53fb12858ae4dd38da2682f280";
const CIV_BOOSTER_BPS = 1333n;
const MANCER_STONK_SHARE = 0.25;
const SMART_LAUNCH_PADS = [
  // V2
  { pad: "0xfcd61b25bbf3abd6cf0070d6328e351cc30eec9f", quote: WETH },
  { pad: "0x8f6782c5aa37804d08a9b7bf3984ff3245fd6cd4", quote: "0xe934e36a439c94017b64a3fece66af12099abf50" },
  { pad: "0xd4f20033586977a2511f4a2db4af7c79a340d70a", quote: "usdg" },
  { pad: "0x4b9dcd6ccfaef0f6d23065dd78e79d5e20ec8cfd", quote: "0x1b0e319c6a659f002271b69db8a7df2f911c153e" },
  { pad: "0xee96d955d5634813374ece4c74f2c0ff71b1f9fb", quote: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec" },
  { pad: "0xb0453a81cbf963903409fff18ad92941e1c7a864", quote: "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9" },
  { pad: "0x0c3b4eded41696eff0ed70841f132b519d81c947", quote: "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea" },
  { pad: "0xdb3c81c841ff88db6cdfbddb0ee049d162a6053b", quote: "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344" },
  { pad: "0x472a1ab6aeb77e3479193fbe83b718f9bf5f8604", quote: "ybtc" },
  // V3
  { pad: "0x5bceefba6fdf437a7388adc5c9056c827baca3b3", quote: WETH },
  { pad: "0x406fd0b957bb8cf1dd57c78540d009578e971131", quote: "0xe934e36a439c94017b64a3fece66af12099abf50" },
  { pad: "0xf0a06ac7bbb0cc3049b68c257c3ee27ccea40eea", quote: "usdg" },
  { pad: "0x5b21f8a5ef81586627b4725844ad447325d0992b", quote: "0x1b0e319c6a659f002271b69db8a7df2f911c153e" },
  { pad: "0xdf03953dca8db733345278a0c5fd2e81fa2a9b54", quote: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec" },
  { pad: "0xc522dfae0d1a140257702392b665183a6de7657f", quote: "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9" },
  { pad: "0xd82da1d8ef59959b170b59147283ab1f2f1ca86a", quote: "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea" },
  { pad: "0x644b19512052a1b6d38d7b16c6c3fb1d3f7270d2", quote: "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344" },
  { pad: "0x2bd7f90cca4660da82aa693cf352ddb6275c76da", quote: "ybtc" },
  // Nightshades civ / anti-snipe specials (GHOSTS, WATCHERS, KNIGHTS, ZOMBIES).
  { pad: NIGHTSHADES_PAD, quote: WETH, civ: true },
];

const MEMES = [
  { name: "StonkBroker", ca: "0xe934e36a439c94017b64a3fece66af12099abf50" },
  { name: "Yard", ca: "0xE3FA12dA7fa026B21817f16622E8AE48fA785166" },
  { name: "Mancer", ca: "0xc72F232a6869e6CF34dC06129AfFD07F8a2a246A" },
  { name: "Wall", ca: "0xb03058b8a39f3967df08d833682c1c99b29821b1" },
  { name: "Derp", ca: "0x6543B7746ca744C4bb2198191E71f40FF04C41b9" },
  { name: "Cashcat", ca: "0x020bfC650A365f8BB26819deAAbF3E21291018b4" },
  { name: "Tendies", ca: "0x45242320DBB855EeA8Fd36804C6487E10E97FCF9" },
  { name: "Index", ca: "0x56910D4409F3a0C78C64DD8D0545FF0705389870" },
  { name: "Pipedog", ca: "0x5Cb6F181081301b44905F3ae15419112ecaBd8A6" },
  { name: "Hmm", ca: "0x7FE995a80075dF3Dc8Ae11A9b82c7FE4202CD87f" },
  { name: "Up", ca: "0x57C0E45cB534413D1C20A4240955d6bB250BB4F1" },
  { name: "Ai", ca: "0x2E8c31162b855A2ffa90F6F8634643Ad6F111e18" },
  { name: "Frong", ca: "0x6245e67affA44a23077f0Ea7f981a8DC743a0c47" },
  { name: "Yolo", ca: "0x62C71cd34a52c30d894419CBcc55Db2aFA8032eA" },
  { name: "Wojak", ca: "0xaCE55FE98Bab14366dD49aB5AA5dF76aA11A3c6f" },
  { name: "Juggernaut", ca: "0xD7321801CAae694090694Ff55A9323139F043B88" },
  { name: "Pons", ca: "0x39dBED3a2bd333467115dE45665cC57F813C4571" },
  { name: "Coat", ca: "0x93a887Beda77a9E2F6D6ed0C9742f04CcEBc8833" },
  { name: "MEME", ca: "0x385f4f8ae47651ce5f58f5265395a669f8281e18" },
  { name: "ZZZ", ca: "0x7dbf38976f6d3b9c529e7d9484a71898b409ee6a" },
  { name: "Chump", ca: "0x0e0d2c89a5a019fe1cf762e5e33187631dacc21b" },
  { name: "Delta", ca: "0xe8ffd7e24187f72afb08d75b1bb13088a989a791" },
  { name: "HOOKR", ca: "0x18e674231a58c239dc7daedcffe15ec3a24cff5c" },
  { name: "PAIR", ca: "0x6b1d42927b1a84ec28fa88d4fc6fa7af404966be" },
  { name: "RSTR", ca: "0x78b96280c3347e0f58a7147b73eb0ec5ffff025d" },
  { name: "Robin", ca: "0x11b70d0243baf75e85ce03201a92b5b7c33beb59" },
  { name: "STANDARD", ca: "0x88ad8DdF1E3898412146a534538d418c6F8A9062" },
  { name: "INU", ca: "0x63Ee32Ac3077d1fbd8a77eBBA2a6ed4b8e9c1e18" },
  { name: "WALLET", ca: "0x0339f5459FC690aC85F1782e15782A151b4A9E1b" },
  { name: "ORBIO", ca: "0xAa07A0e9209e16aC99708C3EC70159c6eF3128A3" },
  { name: "NetNet", ca: "0xCA9c78Dd337A67F6e0077F65F5E9218719d30eDf" },
  { name: "PARE", ca: "0x15d36B6A28d8327ABc7aFABF0F106AE2c9Af5C4d" },
  { name: "HOODRAT", ca: "0x8e62F281f282686fCa6dCB39288069a93fC23F1c" },
  { name: "RAXOL", ca: "0xf44702b17d9abD53815F703e772F35E9c71A53af" },
  { name: "Ghosts", ca: "0xd6b619a75667cfcc827a3b9b75d807d98b5456d2" },
  { name: "Zombies", ca: "0xe4bef9d0845a13bd39c57c7ee4463ff5d0cc20b6" },
  { name: "Knights", ca: "0xb6062468073a43c79cd7fd07fbe496da9ef544c3" },
  { name: "Watchers", ca: "0x4ffefdfefc16daac253140125f50d8be9baffa52" },
];

const STOCKS_FALLBACK = [
  { name: "AAPL", ca: "0xaf3d76f1834a1d425780943c99ea8a608f8a93f9" },
  { name: "AMZN", ca: "0x12f190a9f9d7d37a250758b26824b97ce941bf54" },
  { name: "NVDA", ca: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec" },
  { name: "SLV", ca: "0x411efb0e7f985935daec3d4c3ebaea0d0ad7d89f" },
  { name: "MSFT", ca: "0xe93237c50d904957cf27e7b1133b510c669c2e74" },
  { name: "COST", ca: "0x4ea005168d7f09a7a0ba9d1def21a479950e44c2" },
  { name: "USAR", ca: "0xd917b029c761d264c6a312bbbcda868658ef86a6" },
  { name: "SPCX", ca: "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea" },
  { name: "GOOGL", ca: "0x2e0847e8910a9732eb3fb1bb4b70a580adad4fe3" },
  { name: "RDDT", ca: "0x05b37fb53a299a1b874a619e1c4c404d52c36f4c" },
  { name: "GME", ca: "0x1b0e319c6a659f002271b69db8a7df2f911c153e" },
  { name: "USO", ca: "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344" }
];

async function loadStockUniverse() {
  try {
    const res = await fetch("https://api.robinhood.com/rhj/assets");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const rows = [];
    const seen = new Set();
    for (const a of body.assets || []) {
      if (a.status && !String(a.status).includes("ACTIVE")) continue;
      const d = (a.deployments || []).find((x) => Number(x.chainId) === CHAIN_ID);
      if (!d?.contractAddress) continue;
      const ca = String(d.contractAddress).toLowerCase();
      if (seen.has(ca)) continue;
      seen.add(ca);
      rows.push({ name: a.tokenSymbol || a.tokenName || ca.slice(0, 8), ca });
    }
    rows.sort((x, y) => x.name.localeCompare(y.name));
    if (rows.length) {
      console.log(`  stock universe: ${rows.length} from rhj/assets`);
      return rows;
    }
  } catch (e) {
    console.warn(`[warn] rhj/assets: ${e.message}; using fallback stock list`);
  }
  return STOCKS_FALLBACK;
}

const PROJECTS = {
  stonk: {
    genesisBlock: 12600000, 
    tokenCa: "0xe934e36a439c94017b64a3fece66af12099abf50".toLowerCase(),
    nftCa: "0x539cdd042c2f3d93ebc5be7dfff0c79f3b4fabf0".toLowerCase(),
    activationCa: "0xacd5ae3c060c1137fe2ee86b0ab2ef697456f664".toLowerCase(),
    ammCa: "0xe302733accf4800146e55fc45b46b4e4ffc032d2".toLowerCase(),
    maxSupply: 4444,
    unitValue: 666666,
    ticker: "STONK",
    logo: "Stonkbroker.png",
    yieldMode: "oracle_wallet",
    oracleSource: "0xe7207caa913b54aa4411e847a3a49eee0568cccf".toLowerCase(),
    oracleWeight: 333,
    underConstruction: false,
    teamWallets: 3,
    streams: {
      // Clock In 4.0 (ClockInEngineV4) since 2026-12-17. 3.0 and v2 stay in
      // PROTOCOL_CONTRACTS so leftover token hops to the T4 oracle still count.
      amm: "0x8041d6dd2d487b72d1d038d9cbefe7f05f19d921".toLowerCase(),
      securityBox: "0x55642a3f10f1af5145d3d59021b1d6b03bb8692c".toLowerCase(),
      // Launch Fee Router (Stonk Launcher). Smart Launch bonding tax is
      // counted separately via Clock In Card — see fetchLaunchpadRevenue.
      launchpad: LAUNCH_FEE_ROUTER,
      stockBooster: STOCK_BOOSTER,
    },
    tiers: [
      { id: "T0", name: "Floor Trader", reqTokens: 66666, weight: 100 },
      { id: "T1", name: "Analyst", reqTokens: 166666, weight: 125 },
      { id: "T2", name: "Portfolio Manager", reqTokens: 366666, weight: 160 },
      { id: "T3", name: "Managing Director", reqTokens: 666666, weight: 200 },
      { id: "T4", name: "Partner", reqTokens: 1666666, weight: 333 }
    ]
  },
  mancer: {
    genesisBlock: 29000000, 
    tokenCa: "0xc72F232a6869e6CF34dC06129AfFD07F8a2a246A".toLowerCase(),
    nftCa: "0x797a2e030b7e49107c8f07bf0300ea9cae88ca57".toLowerCase(),
    activationCa: "0x47c2194cAacfC778c0Baa41E10008bb7D720Cd59".toLowerCase(),
    ammCa: "0x2554cad3d851381ec1a16b7bf7b4737ed46b40fe".toLowerCase(),
    maxSupply: 5000,
    unitValue: 500000,
    ticker: "MANCER",
    logo: "logo.png",
    yieldMode: "protocol_vault",
    // This contract emits no Deactivated/ActivationCleared event -- confirmed
    // with the Mancer team. A tier is bound to the NFT, so moving or selling it
    // clears the activation, and the ERC-721 Transfer is the only trace of it.
    // Without this the dashboard reports 0 deactivations forever and
    // activeCount only ever climbs. See reconstruction in fetchActivations.
    deactivateOnTransfer: true,
    oracleSource: "0x47c2194cAacfC778c0Baa41E10008bb7D720Cd59".toLowerCase(), 
    underConstruction: false,
    teamWallets: 2,
    streams: {
      dexCollector: "0x5f3b7E837f2d5b6C38E78eE4f45BD140A226656e".toLowerCase(),
      // MancerRouter (api.mancer.xyz/health swapRouter). Swap notional is the
      // router's own fill event; the collector only receives the fee.
      swapRouter: "0xa62858659c83095eb5e702f0af6a7bb7f370b3e7",
      vault: "0x47c2194cAacfC778c0Baa41E10008bb7D720Cd59".toLowerCase()
    },
    tiers: [
      { id: "T0", name: "Apprentice", reqTokens: 50000, weight: 100 },
      { id: "T1", name: "Mage", reqTokens: 110000, weight: 125 },
      { id: "T2", name: "Wizard", reqTokens: 225000, weight: 160 },
      { id: "T3", name: "Elder", reqTokens: 450000, weight: 200 },
      { id: "T4", name: "Grand Mancer", reqTokens: 1200000, weight: 333 }
    ]
  },
  tickeryard: {
    genesisBlock: 33500000, 
    tokenCa: "0xE3FA12dA7fa026B21817f16622E8AE48fA785166".toLowerCase(),
    nftCa: "0x2756bffc4cccb0cbebeb675a8593ca80c8db8a97".toLowerCase(),
    activationCa: "0xEf5f726990442bC3207d72D1F9DcF8677Cf02358".toLowerCase(),
    ammCa: "0xFe0b24A3b4052aD78f10fa75a27118c3e54a00e6".toLowerCase(),
    maxSupply: 3333,
    unitValue: 300030,
    ticker: "YARD",
    logo: "Yardkeepers.png", 
    yieldMode: "protocol_vault",
    // Same contract generation as Mancer: no Deactivated event, tier bound to
    // the NFT. Reconstruct exits from ERC-721 Transfer, same as mancer.
    deactivateOnTransfer: true,
    oracleSource: "0xEf5f726990442bC3207d72D1F9DcF8677Cf02358".toLowerCase(), 
    underConstruction: false, 
    teamWallets: 0,
    streams: {
      vault: "0xEf5f726990442bC3207d72D1F9DcF8677Cf02358".toLowerCase()
    },
    tiers: [
      { id: "T0", name: "Groundskeeper", reqTokens: 30003, weight: 100 },
      { id: "T1", name: "Apprentice", reqTokens: 45004.5, weight: 125 },
      { id: "T2", name: "Foreman", reqTokens: 90009, weight: 160 },
      { id: "T3", name: "Manager", reqTokens: 150015, weight: 200 },
      { id: "T4", name: "Master", reqTokens: 300030, weight: 333 }
    ]
  },
  cardwall: {
    genesisBlock: 38000000, 
    tokenCa: "0xb03058b8a39f3967df08d833682c1c99b29821b1".toLowerCase(),
    nftCa: "0x890215157dbec26d67605324271b34ba05ee9e58".toLowerCase(),
    // SoftStakingVault — same Anvil family as Mancer/Yard. Confirmed on
    // Blockscout as holding the activated $WALL (not the AMM).
    activationCa: "0xb3f6f0fad13b0b60873ac2a90281ebe431fdb6ed".toLowerCase(),
    ammCa: "0xdd59536f394c4b589e695f5921723b89ea479379".toLowerCase(),
    vaultLedger: "0x0e12931e7b7a6a68c82dfdaf4e98d9c8959720a9".toLowerCase(),
    slabNftCa: "0x8565507566c6a79b57e4eaa70b8232a64003d352".toLowerCase(),
    // Gacha tills. The Alley is the live machine till. The Claw is the crane
    // pool at thecardwall.com/crane. Pull revenue is read in lib/gacha.cjs.
    // Live till as of 2026-11-16. The retired till
    // 0x668676e967e9c3820ee36ef9aadc115165ea5676 is still scanned for history.
    alleyCa: "0x75f16355482a9449160be32cafea19905d6c42a".toLowerCase(),
    clawCa: "0xc004e705ac4dd59c7f43f13934032105e4876b33".toLowerCase(),
    openseaSlug: "thecardwall-nft",
    maxSupply: 4444,
    unitValue: 500000,
    ticker: "WALL",
    logo: "wall.png",
    yieldMode: "protocol_vault",
    // Same contract generation as Mancer: no Deactivated event; sale of the
    // membership clears the stage. ActivationVoided exists for explicit
    // voids; Transfer still has to cover a flip.
    deactivateOnTransfer: true,
    oracleSource: "0xb3f6f0fad13b0b60873ac2a90281ebe431fdb6ed".toLowerCase(),
    underConstruction: false,
    teamWallets: 0,
    streams: {
      vault: "0xb3f6f0fad13b0b60873ac2a90281ebe431fdb6ed".toLowerCase()
    },
    // Wall levels, Foundation through Fortress. Cost is the membership floor
    // plus the $WALL to reach this level. weight splits Anvil staking rewards.
    // rainWeight is the level's base rain points (a star adds more on top).
    tiers: [
      { id: "T0", name: "Foundation", reqTokens: 50000, weight: 100, rainWeight: 2 },
      { id: "T1", name: "First row", reqTokens: 110000, weight: 125, rainWeight: 3 },
      { id: "T2", name: "Reinforced", reqTokens: 225000, weight: 160, rainWeight: 4 },
      { id: "T3", name: "Towered", reqTokens: 450000, weight: 200, rainWeight: 5 },
      { id: "T4", name: "Fortress", reqTokens: 1200000, weight: 333, rainWeight: 6 }
    ]
  },
  // The Mutual Fun. Seats, five funds, enrollment by share class. Not an
  // Anvil vault: fetchMutualFun reads the Dividend Office and the Fund Desk.
  mutualfun: {
    kind: "mutual",
    genesisBlock: 98_000_000,
    tokenCa: "0xc76b6020a3d7f4bb5cee85d44f8b0da6a6ee7616",
    nftCa: "0x1215d567dc4e0f2999dcc262d78d1586ff97154f",
    activationCa: "0xf658b4abdafc6c8d652742d563e9d9ab8b454475",
    ammCa: "0x0959f956a13f73be944d564e301df63e3ba02047",
    maxSupply: 4001,
    unitValue: 0,
    ticker: "TMF",
    logo: "Mutual.png",
    openseaSlug: "themutualfun",
    site: "https://themutual.fun/",
    underConstruction: false,
    teamWallets: 0,
    tiers: [
      { id: "T0", name: "Retail", reqTokens: 40100, weight: 100 },
      { id: "T1", name: "Investor", reqTokens: 100250, weight: 150 },
      { id: "T2", name: "Advisor", reqTokens: 200500, weight: 200 },
      { id: "T3", name: "Institutional", reqTokens: 401000, weight: 250 },
      { id: "T4", name: "Retirement", reqTokens: 1002500, weight: 333 },
    ],
  },
  // Moods by Good Vibes Club. Anvil opened 2026-11-06. The market
  // contract is the AMM (token + collection, 5% random / 15% specific).
  // stakingVault() on that market is the SoftStakingVault.
  moods: {
    genesisBlock: 105539904,
    nftCa: "0xa6eBbDfcFEaFDC7a5a778D6FE514F45BD0a0133d".toLowerCase(),
    tokenCa: "0xb76b35647cabf3b6aaf90fec374c58038478d12f".toLowerCase(),
    activationCa: "0xf9b7cea364dfcdc13d8c1a9d59dd9a26a6dc8d0f".toLowerCase(),
    ammCa: "0x43f5378f0e5202b207f43baa5792c0e766b05d5f".toLowerCase(),
    maxSupply: 3333,
    unitValue: 333333,
    ticker: "STOKED",
    logo: "Moods.png",
    yieldMode: "protocol_vault",
    deactivateOnTransfer: true,
    oracleSource: "0xf9b7cea364dfcdc13d8c1a9d59dd9a26a6dc8d0f".toLowerCase(),
    openseaSlug: "moooods",
    site: "https://cryochamber.superrare.com/#moods-intro",
    underConstruction: false,
    teamWallets: 0,
    streams: {
      vault: "0xf9b7cea364dfcdc13d8c1a9d59dd9a26a6dc8d0f".toLowerCase(),
    },
    // Provenance only (Ethereum) — not scanned as project CAs.
    gvcCa: "0xB8Ea78fcaCEf50d41375E44E6814ebbA36Bb33c4".toLowerCase(),
    cryoChamberCa: "0xAE2ddC0Ae9C498C82c01E34D48a7e84165322f26".toLowerCase(),
    tiers: [
      { id: "T0", name: "Drift", reqTokens: 33333, weight: 100 },
      { id: "T1", name: "Chill", reqTokens: 83333, weight: 125 },
      { id: "T2", name: "Stoked", reqTokens: 166666, weight: 160 },
      { id: "T3", name: "Frozen", reqTokens: 333333, weight: 200 },
      { id: "T4", name: "Stone", reqTokens: 833333, weight: 333 },
    ],
  },
  // Interns by StonkBrokers. Collection + activation live 2026-09-19.
  // Intern Clock In 4.0 (2026-12-17) is the intern yield pot. 3.0 stays on
  // clockInRetiredCa so the trailing week still counts inflows that landed
  // before the switch. InternExchange is the intern AMM ("desks"); names /
  // lending stay empty. internEngineCa is the intern title engine, not Clock In.
  interns: {
    genesisBlock: 66628699,
    tokenCa: "0xe934e36a439c94017b64a3fece66af12099abf50".toLowerCase(),
    nftCa: "0xfc4b0c4f464dc3037cf013934648a8a726d565a5".toLowerCase(),
    activationCa: "0x668ea9e44e0ceb5b203067873e0b9bcdf2214b37".toLowerCase(),
    ammCa: "0xdea32d8aee85b41a0f320ff823e4625aab01f518".toLowerCase(),
    clockInCa: "0x270479b1ff0ed3cb9e521597fbb2d51f51eb54fe".toLowerCase(),
    clockInRetiredCa: "0xf90a384936af8e6fd1c6c0f9ca804da5395bc059".toLowerCase(),
    internEngineCa: "0xf58f19be7c3ab385500862dc2391f42b6596f978".toLowerCase(),
    internExchangeCa: "0xdea32d8aee85b41a0f320ff823e4625aab01f518".toLowerCase(),
    namesCa: "",
    lendingCa: "",
    maxSupply: 8888,
    unitValue: 0,
    ticker: "STONKBROKER",
    logo: "Intern.svg",
    yieldMode: "intern_clockin",
    deactivateOnTransfer: true,
    openseaSlug: "interns",
    site: "https://www.stonkbrokers.cash/docs/interns",
    underConstruction: false,
    teamWallets: 0,
    streams: {},
    tiers: [
      { id: "T0", name: "Freshman", reqTokens: 3333, weight: 100 },
      { id: "T1", name: "Sophomore", reqTokens: 8333, weight: 125 },
      { id: "T2", name: "Junior", reqTokens: 18333, weight: 160 },
      { id: "T3", name: "Senior", reqTokens: 33333, weight: 200 },
      { id: "T4", name: "Alumnus", reqTokens: 83333, weight: 333 },
    ],
  },
  index: {
    kind: "cashflow",
    genesisBlock: 40000000,
    tokenCa: "0x56910d4409f3a0c78c64dd8d0545ff0705389870".toLowerCase(),
    maxSupply: 1_000_000_000,
    unitValue: 1,
    ticker: "INDEX",
    logo: "Index.png",
    llamaSlug: "the-index",
    eligibleMin: 10000,
    site: "https://theindex.finance/",
    underConstruction: false,
    teamWallets: 0,
    tiers: [],
  },
  printer: {
    kind: "machines",
    genesisBlock: 40000000,
    tokenCa: "0x85a574f2ff0795685f58d1d7b0d4b51f148ac489".toLowerCase(),
    nftCa: "0x8c71d170fbd94bcba93bb08fc2cfd0e8620cd9ce".toLowerCase(),
    earningFleet: 7458,
    maxSupply: 200_000_000,
    unitValue: 4250,
    opsFee: 1.15,
    ticker: "PRINTER",
    logo: "Printer.png",
    openseaSlug: "rh-machines",
    site: "https://www.rhmachines.com/",
    underConstruction: false,
    teamWallets: 0,
    tiers: [],
  },
  oakmont: {
    kind: "vault",
    genesisBlock: 40000000,
    tokenCa: "0x5aed379a72bd2533371d153135c47d5eb61babc8".toLowerCase(),
    reserveCa: "0x8d6ff05c40899bfbc618e203052a8cd02d0e9581".toLowerCase(),
    maxSupply: 100_000_000,
    unitValue: 1,
    ticker: "STRIKE",
    logo: "Oakmont.png",
    site: "https://dapp.oakmontvault.xyz/",
    underConstruction: false,
    teamWallets: 0,
    tiers: [],
  },
  coattail: {
    kind: "brokers",
    genesisBlock: 39600000,
    tokenCa: "0x93a887beda77a9e2f6d6ed0c9742f04ccebc8833".toLowerCase(),
    nftCa: "0x1122db21998707f8c2ed8182734356c947fa5e98".toLowerCase(),
    boosterCa: "0x7baf435847a4b45c2e22a7fd13549c3192c95953".toLowerCase(),
    tbaRegistry: "0x000000006551c19487814612e58fe06813775758".toLowerCase(),
    tbaImplementation: "0x32a055d504840e69b7a0b2136264eef643f6312c".toLowerCase(),
    maxSupply: 1_000_000_000,
    collectionSupply: 1776,
    unitValue: 36750,
    ticker: "COAT",
    logo: "Coattail.svg",
    openseaSlug: "coattailbrokers",
    site: "https://www.coattail.cash/",
    underConstruction: false,
    teamWallets: 0,
    tiers: [],
  },
  // One incubator, four Anvil markets. Faction walks live in
  // NIGHTSHADES_FACTIONS so Home / Rankings stay a single nightshades row.
  nightshades: {
    kind: "factions",
    genesisBlock: 62890000,
    ticker: "NIGHT",
    logo: "Knight.png",
    maxSupply: 12000,
    unitValue: 1_000_000,
    underConstruction: false,
    teamWallets: 0,
    factions: ["ghosts", "zombies", "knights", "watchers"],
    tiers: [],
  },
};

// SoftStakingVault Anvil markets under Nightshades. Same activation path as
// Mancer/Yard: lock faction tokens against an NFT; sale clears the slot.
// Tier views revert on-chain; weights follow the Anvil 100/125/160/200/333
// ladder scaled to tokensPerNFT = 1e6.
const NIGHTSHADES_TIER_LADDER = [
  { id: "T0", name: "Shade", reqTokens: 100000, weight: 100 },
  { id: "T1", name: "Specter", reqTokens: 220000, weight: 125 },
  { id: "T2", name: "Wraith", reqTokens: 450000, weight: 160 },
  { id: "T3", name: "Phantom", reqTokens: 900000, weight: 200 },
  { id: "T4", name: "Revenant", reqTokens: 2400000, weight: 333 },
];

const NIGHTSHADES_FACTIONS = {
  ghosts: {
    genesisBlock: 62890000,
    tokenCa: "0xd6b619a75667cfcc827a3b9b75d807d98b5456d2".toLowerCase(),
    nftCa: "0x7cd6e36286f92f55cc8f498e36e10a975a332aac".toLowerCase(),
    activationCa: "0xf8de142e9f6c4b5f276416b4bcad01758acdcace".toLowerCase(),
    ammCa: "0x5c13f5f4bc85205e3aab278f7007b1c17bc958ea".toLowerCase(),
    maxSupply: 3000,
    unitValue: 1_000_000,
    ticker: "GHOSTS",
    logo: "Knight.png",
    yieldMode: "protocol_vault",
    deactivateOnTransfer: true,
    oracleSource: "0xf8de142e9f6c4b5f276416b4bcad01758acdcace".toLowerCase(),
    underConstruction: false,
    teamWallets: 0,
    streams: { vault: "0xf8de142e9f6c4b5f276416b4bcad01758acdcace".toLowerCase() },
    tiers: NIGHTSHADES_TIER_LADDER,
  },
  zombies: {
    genesisBlock: 62890000,
    tokenCa: "0xe4bef9d0845a13bd39c57c7ee4463ff5d0cc20b6".toLowerCase(),
    nftCa: "0xcc87ff3b3c08fc04c1f60f54989eb7dfab3e0b31".toLowerCase(),
    activationCa: "0x8fef7779c917ca4db5bd4b2691aaab4122531361".toLowerCase(),
    ammCa: "0xf816103f6a9722b9256f3ede7d85d9495e46c32d".toLowerCase(),
    maxSupply: 3000,
    unitValue: 1_000_000,
    ticker: "ZOMBIES",
    logo: "Knight.png",
    yieldMode: "protocol_vault",
    deactivateOnTransfer: true,
    oracleSource: "0x8fef7779c917ca4db5bd4b2691aaab4122531361".toLowerCase(),
    underConstruction: false,
    teamWallets: 0,
    streams: { vault: "0x8fef7779c917ca4db5bd4b2691aaab4122531361".toLowerCase() },
    tiers: NIGHTSHADES_TIER_LADDER,
  },
  knights: {
    genesisBlock: 62890000,
    tokenCa: "0xb6062468073a43c79cd7fd07fbe496da9ef544c3".toLowerCase(),
    nftCa: "0x63a405ef2d9937675925ac8a99ce1694bcfd2922".toLowerCase(),
    activationCa: "0xe6253d5548844b943ad4ff99680d429fd73d600c".toLowerCase(),
    ammCa: "0xfd5888e566945d594596bfd6cd60cbbb924553a9".toLowerCase(),
    maxSupply: 3000,
    unitValue: 1_000_000,
    ticker: "KNIGHTS",
    logo: "Knight.png",
    yieldMode: "protocol_vault",
    deactivateOnTransfer: true,
    oracleSource: "0xe6253d5548844b943ad4ff99680d429fd73d600c".toLowerCase(),
    underConstruction: false,
    teamWallets: 0,
    streams: { vault: "0xe6253d5548844b943ad4ff99680d429fd73d600c".toLowerCase() },
    tiers: NIGHTSHADES_TIER_LADDER,
  },
  watchers: {
    genesisBlock: 62890000,
    tokenCa: "0x4ffefdfefc16daac253140125f50d8be9baffa52".toLowerCase(),
    nftCa: "0x291cbcd1e9f44724ed5acbdc6e1ddd72b28f7911".toLowerCase(),
    activationCa: "0x9507068897b4f60adb12ca9032e0cf03dfac13d4".toLowerCase(),
    ammCa: "0x51bc21f0965ed9344a16c62923af1c68deaf6fab".toLowerCase(),
    maxSupply: 3000,
    unitValue: 1_000_000,
    ticker: "WATCHERS",
    logo: "Knight.png",
    yieldMode: "protocol_vault",
    deactivateOnTransfer: true,
    oracleSource: "0x9507068897b4f60adb12ca9032e0cf03dfac13d4".toLowerCase(),
    underConstruction: false,
    teamWallets: 0,
    streams: { vault: "0x9507068897b4f60adb12ca9032e0cf03dfac13d4".toLowerCase() },
    tiers: NIGHTSHADES_TIER_LADDER,
  },
};

// Oracle AMM sample: protocol contracts that fund Clock In / the T4 TBA.
// v4 is live (2026-12-17). v3 and v2 stay so leftover hops still count. The
// Safety Deposit Clock In router (0x55642a3f) is deliberately absent — its
// outbound STONK/stock is broker claim rounds from locker fees already booked
// on the box series. Sampling those as AMM and scaling by network weight would
// double-count locker Clock-In as swap rev.
const PROTOCOL_CONTRACTS = [
  "0x8041d6dd2d487b72d1d038d9cbefe7f05f19d921",
  "0xf4129019d8838f2555bdc8ecb3024a02145dbc58",
  "0x1f12fe622c11947f93f53d63f68f7f46b6d081c9",
  "0xeca5726dae1e53365c37ffc02369d947a91d71f9"
];

// InternExchange.FeeRouted(address indexed quote, address indexed pool,
// uint256 toDesk, uint256 toEngine, uint256 toTreasury)
const FEE_ROUTED_TOPIC = ethers.id("FeeRouted(address,address,uint256,uint256,uint256)");
// MancerRouter fill. Indexed recipient / payer / tokenOut. Data words:
// amountIn, amountOut, tokenIn, fee, feeBps. Confirmed against a live fill
// whose fee word was exactly feeBps of amountIn and matched the WETH sent
// to the dex collector.
const MANCER_SWAP_TOPIC = "0x2c5df8715e2dd0c9883d8b499379d3dbcc6ee64174fed5d9e7be7b50319c75c5";

const ACTIVATION_ABI = [
  "event ActivationUpgraded(uint256 indexed tokenId, address indexed owner, uint8 fromTier, uint8 toTier, uint256 feePaid)",
  "event ActivationUpgraded(uint256 indexed tokenId, address indexed owner, uint256 fromTier, uint256 toTier, uint256 feePaid)",
  "event Activated(uint256 indexed tokenId, address indexed owner, uint256 tier, uint256 feePaid)",
  "event Activated(uint256 tokenId, address owner, uint256 tier, uint256 feePaid)",
  "event Activated(uint256 indexed tokenId, address indexed owner, uint8 tier, uint256 feePaid)",
  "event Activated(uint256 tokenId, address owner, uint8 tier, uint256 feePaid)",
  "event Activated(uint256 indexed tokenId, address indexed owner, uint256 tier)",
  "event Activated(uint256 tokenId, address owner, uint256 tier)",
  "event Deactivated(uint256 indexed tokenId, address indexed owner)",
  "event Deactivated(uint256 indexed tokenId)",
  "event Deactivated(uint256 tokenId)",
  "event Deactivated(uint256 indexed tokenId, address indexed owner, uint256 tier)",
  "event Deactivated(uint256 indexed tokenId, address indexed owner, uint8 tier)",
  "event Deactivated(uint256 tokenId, address owner, uint256 tier)",
  "event Deactivated(uint256 tokenId, address owner, uint8 tier)",
  "event ActivationCleared(uint256 indexed tokenId, address indexed owner)",
  "event ActivationCleared(uint256 indexed tokenId)",
  "event ActivationCleared(uint256 tokenId)",
  // SoftStakingVault (Mancer / Yard / Card Wall): upgrade and void names
  // differ from Stonk's ActivationUpgraded / Deactivated.
  "event TierUpgraded(uint256 indexed tokenId, address indexed owner, uint8 fromTier, uint8 toTier, uint256 feePaid)",
  "event ActivationVoided(uint256 indexed tokenId, address indexed owner)"
];
const iface = new ethers.Interface(ACTIVATION_ABI);

// ERC-721 and ERC-20 share this topic0. They are told apart by shape: a 721
// indexes all three params, so a real NFT transfer has 4 topics and empty data.
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)").toLowerCase();
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const topicToAddr = (t) => (t ? ("0x" + t.slice(-40)).toLowerCase() : null);

// Blockscout returns these as decimal strings on some routes and hex on others.
const logNum = (val) => {
  if (val === undefined || val === null) return 0;
  if (typeof val === "number") return val;
  const str = val.toString().trim();
  return str.startsWith("0x") || str.startsWith("0X") ? parseInt(str, 16) : parseInt(str, 10);
};

// Activation and transfer logs come from two different contracts, so they
// arrive as two independently-sorted lists. Ordering the merge by
// (block, txIndex, logIndex) is what makes "transferred AFTER activating"
// decidable -- and it has to hold within a block, not just across blocks,
// because an activate-then-flip can land in one.
function mergeChronological(a, b) {
  return [...a, ...b].sort((x, y) => {
    const bd = logNum(x.blockNumber) - logNum(y.blockNumber);
    if (bd !== 0) return bd;
    const td = logNum(x.transactionIndex) - logNum(y.transactionIndex);
    if (td !== 0) return td;
    const xi = x.logIndex !== undefined ? x.logIndex : (x.log_index !== undefined ? x.log_index : x.index);
    const yi = y.logIndex !== undefined ? y.logIndex : (y.log_index !== undefined ? y.log_index : y.index);
    return logNum(xi) - logNum(yi);
  });
}

let ethPriceUsd = 1917;
let tokenPrices = {};
let allDexPairs = [];

/**
 * Holder count, from the gg-index fold rather than Blockscout.
 *
 * This one call was 45 of the 58 credits a run spent, and it grew more
 * expensive as a project succeeded: it paged the entire holder list -- 28,000
 * addresses for STONK -- purely to count the entries above a dust threshold.
 * The index maintains that count continuously and answers it in one request.
 *
 * The dust rule is unchanged, only relocated. `dustThreshold = isNft ? 1n :
 * 1e18` is now the index's default floor of one whole token, derived from the
 * token's own decimals, so `isNft` no longer needs passing.
 *
 * **This throws where the old version returned 0.** That is the point. The old
 * version answered 0 for a failed read as readily as for a genuinely empty
 * token, and data.json is rewritten in full each run -- so one bad response
 * published "no holders" and overwrote the correct figure. Halting is what the
 * existing 402 guard already does for the same reason.
 */
async function fetchTokenHoldersSafe(contractAddress) {
  if (!contractAddress || contractAddress === ZERO_ADDR) return 0;
  return gg.holders(contractAddress);
}

async function loadMarketPrices() {
  const previous = readPreviousData();
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/ETH-USD/ticker");
    const j = await r.json();
    if (j?.price) ethPriceUsd = parseFloat(j.price);
  } catch {}

  const markets = {};
  const priceTargets = [
    ...Object.entries(PROJECTS).filter(([, conf]) => conf.kind !== "factions" && conf.tokenCa),
    ...Object.entries(NIGHTSHADES_FACTIONS),
  ];
  for (const [key, conf] of priceTargets) {
      const prevPx = previous.projects?.[key]?.market?.tokenPriceUsd
        || previous.projects?.nightshades?.factions?.[key]?.market?.tokenPriceUsd;
      const carryPx = prevPx > 0 && prevPx !== 0.03 ? prevPx : 0;
      markets[key] = {
        ethPriceUsd,
        tokenPriceUsd: carryPx,
        nftFloorEth: previous.projects?.[key]?.market?.nftFloorEth
          || previous.projects?.nightshades?.factions?.[key]?.market?.nftFloorEth
          || 0,
      };
      try {
        const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${conf.tokenCa}`);
        const j = await r.json();
        if (j?.pairs?.length) {
          const rhPairs = j.pairs.filter(p => p.chainId === 'robinhood' || (p.url && p.url.includes('robinhood')));
          if (rhPairs.length > 0) {
              rhPairs.forEach(p => allDexPairs.push(p));
              
              // SORT FIX: Sort by Transactions, then Volume, bypassing fake high-liquidity scam pools
              const best = rhPairs.sort((a, b) => {
                  const txsA = (a.txns?.h24?.buys || 0) + (a.txns?.h24?.sells || 0);
                  const txsB = (b.txns?.h24?.buys || 0) + (b.txns?.h24?.sells || 0);
                  if (txsB !== txsA) return txsB - txsA;
                  
                  const volDiff = (b.volume?.h24 || 0) - (a.volume?.h24 || 0);
                  if (volDiff !== 0) return volDiff;
                  
                  return (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0);
              })[0];
              
              let priceUsd = parseFloat(best.priceUsd || 0);
              
              if (best.quoteToken?.address?.toLowerCase() === conf.tokenCa.toLowerCase()) {
                  const priceNative = parseFloat(best.priceNative || 1);
                  if (priceNative > 0) priceUsd = priceUsd / priceNative;
              }
              
              if (priceUsd > 0) markets[key].tokenPriceUsd = priceUsd;
          }
        }
      } catch {}
      
      if (conf.nftCa && conf.unitValue > 1 && conf.kind !== "brokers") {
        markets[key].nftFloorEth = +((conf.unitValue * markets[key].tokenPriceUsd * 1.10) / ethPriceUsd).toFixed(3);
      }
      tokenPrices[conf.tokenCa.toLowerCase()] = markets[key].tokenPriceUsd;
      await sleep(250);
  }

  {
    const fKeys = Object.keys(NIGHTSHADES_FACTIONS);
    const px = fKeys.map((k) => markets[k]?.tokenPriceUsd || 0).filter((n) => n > 0);
    const fl = fKeys.map((k) => markets[k]?.nftFloorEth || 0).filter((n) => n > 0);
    const avg = (xs) => (xs.length ? xs.reduce((s, n) => s + n, 0) / xs.length : 0);
    markets.nightshades = {
      ethPriceUsd,
      tokenPriceUsd: avg(px),
      nftFloorEth: +avg(fl).toFixed(3),
    };
  }

  if (PROJECTS.cardwall) {
    const os = await fetchCardWallStarFloors(PROJECTS.cardwall);
    if (os.collectionEth > 0) {
      markets.cardwall.nftFloorEth = +os.collectionEth.toFixed(3);
      markets.cardwall.floorSource = "opensea";
    }
    // GraphQL is the live per-star book. The unfiltered listing walk and last
    // hour's array only fill a star the live read missed. Keeping the whole
    // previous array on any failure republished one October read for weeks
    // after the listings had moved, which is what the Anvil scan prices.
    let stars = os.byRarity;
    try {
      stars = mergeStarSlots(await fetchStarFloorsGraphql(PROJECTS.cardwall.openseaSlug), stars);
    } catch (e) {
      console.warn(`[warn] cardwall star floors: ${e.message}`);
    }
    if ((stars || []).filter((v) => Number(v) > 0).length < 5) {
      try {
        stars = mergeStarSlots(stars, await fetchStarFloorsRest(PROJECTS.cardwall.openseaSlug));
      } catch (e) {
        console.warn(`[warn] cardwall star floors (rest): ${e.message}`);
      }
    }
    const prevStars = previous.projects?.cardwall?.market?.starFloorEth;
    stars = mergeStarSlots(stars, prevStars);
    markets.cardwall.starFloorEth = stars;
    console.log(
      `  cardwall stars ${stars.map((v) => (Number(v) > 0 ? Number(v) : "—")).join(" / ")} ETH`,
    );
  }

  if (PROJECTS.coattail) {
    const os = await fetchCardWallStarFloors(PROJECTS.coattail);
    if (os.collectionEth > 0) {
      markets.coattail.nftFloorEth = +os.collectionEth.toFixed(3);
      markets.coattail.floorSource = "opensea";
    }
  }

  // Interns activate in $STONKBROKER. There is no intern ERC-20 yet, so the
  // activation-cost tiles reuse the parent token's DexScreener print.
  if (PROJECTS.interns) {
    let internFloor = 0;
    for (let attempt = 0; attempt < 3 && !(internFloor > 0); attempt++) {
      try {
        internFloor = await fetchCollectionFloorGraphql("interns");
      } catch (e) {
        console.warn(`[warn] intern floor: ${e.message}`);
        if (attempt < 2) await sleep(800 * (attempt + 1));
      }
    }
    if (!(internFloor > 0)) internFloor = Number(previous.projects?.interns?.market?.nftFloorEth) || 0;
    markets.interns = {
      ethPriceUsd,
      tokenPriceUsd: markets.stonk?.tokenPriceUsd || 0,
      nftFloorEth: internFloor > 0 ? +internFloor.toFixed(4) : 0,
      ...(internFloor > 0 ? { floorSource: "opensea" } : {}),
    };
  }

  if (markets.interns) {
    try {
      const listings = await fetchInternFloorListings(25);
      if (listings.length) {
        markets.interns.floorListings = listings;
        markets.interns.floorSource = "opensea";
        const cheap = listings[0];
        const sym = String(cheap.symbol || "").toUpperCase();
        if ((sym === "ETH" || sym === "WETH") && cheap.ask > 0) {
          markets.interns.nftFloorEth = +Number(cheap.ask).toFixed(4);
        } else if (cheap.usd > 0 && ethPriceUsd > 0) {
          markets.interns.nftFloorEth = +(cheap.usd / ethPriceUsd).toFixed(4);
        }
        console.log(`  intern floor listings ${listings.length} · cheapest ${cheap.ask} ${cheap.symbol}`);
      }
    } catch (e) {
      console.warn(`[warn] intern floor listings: ${e.message}`);
      const prev = previous.projects?.interns?.market?.floorListings;
      if (Array.isArray(prev) && prev.length) {
        markets.interns.floorListings = prev;
        if (previous.projects?.interns?.market?.floorSource === "opensea") {
          markets.interns.floorSource = "opensea";
        }
      }
    }
  }

  if (markets.moods && PROJECTS.moods?.openseaSlug) {
    let moodFloor = 0;
    for (let attempt = 0; attempt < 3 && !(moodFloor > 0); attempt++) {
      try {
        moodFloor = await fetchCollectionFloorGraphql(PROJECTS.moods.openseaSlug);
      } catch (e) {
        console.warn(`[warn] moods floor: ${e.message}`);
        if (attempt < 2) await sleep(800 * (attempt + 1));
      }
    }
    if (moodFloor > 0) {
      markets.moods.nftFloorEth = +moodFloor.toFixed(4);
      markets.moods.floorSource = "opensea";
      console.log(`  moods floor ${markets.moods.nftFloorEth} ETH`);
    }
  }

  if (markets.stonk) {
    try {
      // Need >10 asks so Entry can show the OpenSea floor after the cheapest
      // 3 / 5 / 10 listings clear against the Anvil token floor.
      const listings = await fetchBrokerFloorListings(25);
      if (listings.length) {
        markets.stonk.floorListings = listings;
        markets.stonk.floorSource = "opensea";
        const cheap = listings[0];
        // Override the Anvil-derived nftFloorEth written above — that formula
        // is unit × spot × 1.10 and stacks on the implied line. OpenSea ask
        // is the marketplace floor the Entry chart compares against Anvil.
        const sym = String(cheap.symbol || "").toUpperCase();
        if ((sym === "ETH" || sym === "WETH") && cheap.ask > 0) {
          markets.stonk.nftFloorEth = +Number(cheap.ask).toFixed(4);
        } else if (cheap.usd > 0 && ethPriceUsd > 0) {
          markets.stonk.nftFloorEth = +(cheap.usd / ethPriceUsd).toFixed(4);
        }
        console.log(`  stonk floor listings ${listings.length} · cheapest ${cheap.ask} ${cheap.symbol} · floorEth ${markets.stonk.nftFloorEth}`);
      }
    } catch (e) {
      console.warn(`[warn] stonk floor listings: ${e.message}`);
      const prev = previous.projects?.stonk?.market?.floorListings;
      if (Array.isArray(prev) && prev.length) {
        markets.stonk.floorListings = prev;
        if (previous.projects?.stonk?.market?.floorSource === "opensea") {
          markets.stonk.floorSource = "opensea";
        }
        const cheap = prev[0];
        const sym = String(cheap?.symbol || "").toUpperCase();
        if ((sym === "ETH" || sym === "WETH") && cheap.ask > 0) {
          markets.stonk.nftFloorEth = +Number(cheap.ask).toFixed(4);
        }
      }
    }
  }

  return markets;
}

function internContractsReady(conf) {
  return !!(conf?.nftCa && conf?.activationCa);
}

const DORMANT_COUNT_SEL = ethers.id("dormantCount()").slice(0, 10);
const INDEX_NOT_READY = /409|404|not indexed|unknown token|backfill|absent|no historical/i;

/** Unique current owners of released interns. A token whose last Transfer is
 *  still the sweep mint (from = 0) is dormant in a parent TBA and is not a
 *  circulating holder. gg-index will count those TBA wallets once the NFT is
 *  folded; this walk is the intern-correct number until then. */
function internLiveHoldersFromTransfers(logs) {
  const last = new Map();
  for (const log of logs || []) {
    const topics = log.topics && Array.isArray(log.topics) ? log.topics.filter((t) => t !== null) : [];
    if (topics.length !== 4) continue;
    const from = topicToAddr(topics[1]);
    const to = topicToAddr(topics[2]);
    last.set(BigInt(topics[3]).toString(), { from, to });
  }
  const owners = new Set();
  for (const { from, to } of last.values()) {
    if (!from || from === ZERO_ADDR) continue;
    if (to && to !== ZERO_ADDR && to !== "0x000000000000000000000000000000000000dead") owners.add(to);
  }
  return owners.size;
}

async function attachInternOwnership(conf, ownership) {
  try {
    const raw = await rpc.calls([{ to: conf.nftCa, data: DORMANT_COUNT_SEL }]);
    const dormant = Number(decodeUint(raw[0]) ?? 0n);
    if (!Number.isFinite(dormant) || dormant < 0) return ownership;
    const max = Number(conf.maxSupply) || 8888;
    const live = Math.max(0, max - dormant);
    ownership.dormantInterns = dormant;
    ownership.liveInterns = live;
    ownership.circulatingNftSupply = Math.max(0, live - (ownership.ammVaultNfts || 0));
    try {
      const cacheFile = "cache_interns_nft_logs.json";
      if (fs.existsSync(cacheFile)) {
        const n = internLiveHoldersFromTransfers(JSON.parse(fs.readFileSync(cacheFile, "utf8")));
        if (n > 0) {
          ownership.nftHolders = n;
          console.log(`  interns live holders from transfers: ${n}`);
        }
      }
    } catch (e) {
      console.warn(`[warn] interns live holders: ${e.message}`);
    }
    if (ownership.circulatingNftSupply > 0) {
      ownership.ownershipRatio = parseFloat(Math.min(100, ((ownership.nftHolders || 0) / ownership.circulatingNftSupply) * 100).toFixed(2));
    }
    const holders = Number(ownership.nftHolders) || 0;
    const dateStr = dates.utcIso();
    if (!ownership.historicalGrowth) ownership.historicalGrowth = { labels: [], data: [] };
    const hist = ownership.historicalGrowth;
    if (hist.labels.length && dates.dateKey(hist.labels[hist.labels.length - 1]) === dateStr) {
      hist.data[hist.data.length - 1] = holders;
    } else {
      hist.labels.push(dateStr);
      hist.data.push(holders);
    }
    console.log(`  interns live/dormant: ${live}/${dormant}`);
  } catch (e) {
    console.warn(`[warn] interns dormantCount: ${e.message}`);
  }
  return ownership;
}

function moodsContractsReady(conf) {
  return !!(conf?.nftCa && conf?.tokenCa && conf?.ammCa && conf?.activationCa);
}

function buildMoodsStub(conf, markets, prev = {}) {
  const eth = Number(markets.moods?.ethPriceUsd) || Number(markets.stonk?.ethPriceUsd) || ethPriceUsd;
  const tiers = (conf.tiers || []).map((t) => ({
    tier: t.id,
    name: t.name,
    reqTokens: t.reqTokens,
    multiplier: `${((t.weight || 100) / 100).toFixed(2)}x`,
    weight: t.weight,
    floorEth: 0,
    trackedAnnualYieldUsd: 0,
    dailyDates: [],
    dailyYields: [],
  }));
  return {
    market: {
      ethPriceUsd: eth,
      tokenPriceUsd: Number(markets.moods?.tokenPriceUsd) || 0,
      nftFloorEth: Number(prev.market?.nftFloorEth) || 0,
    },
    activation: prev.activation || {
      activeCount: 0,
      percentActivated: 0,
      breakdown: {},
      dualBurn: { totalBurnTokens: 0, equivalentBrokersBurnt: 0 },
      history: { labels: [], cumulative: [], dailyActivations: [], dailyDeactivations: [] },
    },
    ownership: prev.ownership || {
      currentMaxSupply: conf.maxSupply,
      ammVaultNfts: 0,
      circulatingNftSupply: 0,
      nftHolders: 0,
      stonkHolders: 0,
      ownershipRatio: 0,
    },
    tiers,
    revenue: prev.revenue || {},
    lockedLp: prev.lockedLp || null,
    dailySnapshots: prev.dailySnapshots || [],
    underConstruction: true,
    config: {
      ticker: conf.ticker,
      unitValue: conf.unitValue || 0,
      logo: conf.logo,
      nftCa: conf.nftCa || "",
      tokenCa: conf.tokenCa || "",
      activationCa: conf.activationCa || "",
      ammCa: conf.ammCa || "",
      site: conf.site,
      maxSupply: conf.maxSupply,
      openseaSlug: conf.openseaSlug || "",
      gvcCa: conf.gvcCa || "",
      cryoChamberCa: conf.cryoChamberCa || "",
    },
  };
}

function buildInternStub(conf, markets, prev = {}) {
  const stonkPx = Number(markets.interns?.tokenPriceUsd) || Number(markets.stonk?.tokenPriceUsd) || 0;
  const eth = Number(markets.interns?.ethPriceUsd) || Number(markets.stonk?.ethPriceUsd) || ethPriceUsd;
  const tiers = (conf.tiers || []).map((t) => ({
    tier: t.id,
    name: t.name,
    reqTokens: t.reqTokens,
    multiplier: `${((t.weight || 100) / 100).toFixed(2)}x`,
    weight: t.weight,
    floorEth: 0,
    trackedAnnualYieldUsd: 0,
    dailyDates: [],
    dailyYields: [],
  }));
  return {
    market: {
      ethPriceUsd: eth,
      tokenPriceUsd: stonkPx,
      nftFloorEth: Number(prev.market?.nftFloorEth) || 0,
    },
    activation: prev.activation || {
      activeCount: 0,
      percentActivated: 0,
      breakdown: {},
      dualBurn: { totalBurnTokens: 0, equivalentBrokersBurnt: 0 },
      history: { labels: [], cumulative: [], dailyActivations: [], dailyDeactivations: [] },
    },
    ownership: prev.ownership || {
      currentMaxSupply: conf.maxSupply,
      ammVaultNfts: 0,
      circulatingNftSupply: 0,
      nftHolders: 0,
      stonkHolders: 0,
      ownershipRatio: 0,
      liveInterns: 0,
      dormantInterns: conf.maxSupply,
    },
    tiers,
    revenue: prev.revenue || {},
    lockedLp: prev.lockedLp || null,
    dailySnapshots: prev.dailySnapshots || [],
    underConstruction: true,
    config: {
      ticker: conf.ticker,
      unitValue: conf.unitValue || 0,
      logo: conf.logo,
      nftCa: conf.nftCa || "",
      tokenCa: conf.tokenCa || "",
      activationCa: conf.activationCa || "",
      ammCa: conf.ammCa || "",
      clockInCa: conf.clockInCa || "",
      internEngineCa: conf.internEngineCa || "",
      internExchangeCa: conf.internExchangeCa || conf.ammCa || "",
      site: conf.site,
      maxSupply: conf.maxSupply,
      parentKey: "stonk",
    },
  };
}

const LOG_CURSORS = path.join(__dirname, "cache", "log-cursors.json");

function readLogCursors() {
  try {
    const saved = JSON.parse(fs.readFileSync(LOG_CURSORS, "utf8"));
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function writeLogCursor(key, block) {
  const all = readLogCursors();
  const n = Number(block);
  if (!Number.isFinite(n) || n < 0) return;
  if (all[key] === n) return;
  all[key] = n;
  fs.mkdirSync(path.dirname(LOG_CURSORS), { recursive: true });
  const tmp = `${LOG_CURSORS}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, LOG_CURSORS);
}

async function fetchAllLogs(projectKey, address, genesisBlock, topic0 = null) {
  if (!address || address === "0x0000000000000000000000000000000000000000") return [];

  // eth_blockNumber straight off the node. The old default of 999999999 on a
  // failed read was load-bearing in the wrong direction: it made the loop scan
  // to a block that does not exist.
  const latestBlock = await rpc.blockNumber();

  const cacheFile = `cache_${projectKey}_logs.json`;
  let cachedLogs = [];
  let lastProcessedBlock = genesisBlock;

  try {
      if (fs.existsSync(cacheFile)) {
          cachedLogs = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
          if (cachedLogs.length > 0) {
              const highestBlock = Math.max(...cachedLogs.map(l => {
                  let b = l.blockNumber;
                  return b ? (b.toString().startsWith("0x") ? parseInt(b, 16) : parseInt(b, 10)) : 0;
              }));
              if (highestBlock > lastProcessedBlock) {
                  lastProcessedBlock = highestBlock;
              }
          }
      }
  } catch (e) {}

  // A quiet contract whose last log is days behind head used to re-walk that
  // whole empty tail every hour (tickeryard_nft: ~2M blocks, 0 new logs).
  // The cursor is the last block fully scanned, not the last matching log.
  const savedCursor = Number(readLogCursors()[projectKey]);
  if (savedCursor > lastProcessedBlock) lastProcessedBlock = savedCursor;

  let allLogs = [...cachedLogs];
  const fromBlock = lastProcessedBlock === genesisBlock ? genesisBlock : lastProcessedBlock + 1;
  let fetchedNewLogs = false;

  // eth_getLogs directly, replacing the paged Blockscout walk.
  //
  // The hand-rolled adaptive stepping is gone because rpc.getLogs already does
  // it, and does it against the failure this version could not see. Blockscout
  // signalled "too many results" by returning exactly 1,000 and saying nothing;
  // the node has TWO signals -- a silent 10,000-result cap and an explicit
  // "exceeds limit" error -- and treats both as "narrow the window" rather than
  // as a hard failure to retry unchanged.
  //
  // Timestamps are the one thing raw eth_getLogs will not give us: this node
  // returns blockTimestamp as 0x0, and the activation parser below depends on
  // it. They come from the interpolated anchor table instead -- measured to
  // ~12s of true block time, against day and 24h/7d/30d buckets. See
  // lib/blocktime.cjs.
  if (fromBlock <= latestBlock) {
    const fresh = await fetchLogsWithTimestamps(
      rpc,
      {
        address,
        fromBlock,
        toBlock: latestBlock,
        topics: topic0 ? [topic0] : undefined,
      },
      projectKey,
      blockTime,
    );

    if (fresh.length > 0) {
      allLogs.push(...fresh);
      fetchedNewLogs = true;
    }
    writeLogCursor(projectKey, latestBlock);
  }

  const parseNum = (val) => {
    if (val === undefined || val === null) return 0;
    if (typeof val === 'number') return val;
    const str = val.toString().trim();
    if (str.startsWith("0x") || str.startsWith("0X")) return parseInt(str, 16);
    return parseInt(str, 10);
  };

  const uniqueLogsMap = new Map();
  for (const log of allLogs) {
      const idxStr = log.logIndex !== undefined ? log.logIndex : (log.log_index !== undefined ? log.log_index : (log.index !== undefined ? log.index : "0"));
      const idx = parseNum(idxStr);
      uniqueLogsMap.set(log.transactionHash + "-" + idx, log); 
  }
  const uniqueLogs = Array.from(uniqueLogsMap.values());

  uniqueLogs.sort((a, b) => {
    const blockA = parseNum(a.blockNumber);
    const blockB = parseNum(b.blockNumber);
    if (blockA !== blockB) return blockA - blockB;

    const txIdxA = parseNum(a.transactionIndex);
    const txIdxB = parseNum(b.transactionIndex);
    if (txIdxA !== txIdxB) return txIdxA - txIdxB;

    const logIdxA = parseNum(a.logIndex !== undefined ? a.logIndex : (a.log_index !== undefined ? a.log_index : a.index));
    const logIdxB = parseNum(b.logIndex !== undefined ? b.logIndex : (b.log_index !== undefined ? b.log_index : b.index));
    return logIdxA - logIdxB;
  });

  if (fetchedNewLogs || !fs.existsSync(cacheFile)) {
      fs.writeFileSync(cacheFile, JSON.stringify(uniqueLogs));
  }

  return uniqueLogs;
}

/**
 * Supply lost to burns, plus (for STONK) tokens locked in activation.
 *
 * Was four metered calls -- tokensupply, then a tokenbalance per burn address,
 * plus one for the activation contract. Now one batched supply read and, where
 * needed, one batched balance read.
 *
 * Amounts are scaled by the token's OWN decimals rather than a hardcoded 1e18.
 * Every one of these is an 18-decimal token today, so this changes no current
 * number -- but the constant was an assumption the payload never stated, and
 * the batch endpoint hands us the real value for free.
 */
async function getTrueDeflationStats(conf) {
  const stats = await gg.supplies([conf.tokenCa]);
  const s = stats.get(conf.tokenCa.toLowerCase());

  if (!s || s.supply === null) {
    throw new Error(`supply read failed for ${conf.ticker} (${conf.tokenCa})`);
  }

  const scale = 10 ** (s.decimals ?? 18);
  const currentSupply = Number(s.supply) / scale;

  // A zero supply is not a 100% burn, it is a failed read that answered.
  //
  // The burn below is `maxSupply * unitValue - currentSupply`, so a zero here
  // reports the entire supply as destroyed. That is not hypothetical: on 8/19
  // every project recorded exactly its own full supply as burnt -- STONK
  // 2,962,663,704, which is 4444 x 666666 to the token -- and those rows are
  // still in the committed snapshot history. The null check above does not
  // catch it, because the call succeeded and returned a number.
  if (!(currentSupply > 0)) {
    throw new Error(`supply read returned zero for ${conf.ticker} (${conf.tokenCa})`);
  }

  // A reverted burn-balance read is unknown, not zero. ERC-721 balanceOf(0x0)
  // reverts by spec, and treating that as a zero balance would understate the
  // burn -- so it is surfaced rather than absorbed.
  if (s.dead === null || s.zero === null) {
    throw new Error(`burn balance read failed for ${conf.ticker} (${conf.tokenCa})`);
  }
  const deadBalance = (Number(s.dead) + Number(s.zero)) / scale;

  let lockedBalance = 0;
  if (conf.ticker === "STONK") {
    const bals = await gg.balances(conf.tokenCa, [conf.activationCa]);
    const locked = bals.get(conf.activationCa.toLowerCase());
    if (locked === null || locked === undefined) {
      throw new Error(`locked balance read failed for ${conf.ticker}`);
    }
    lockedBalance = Number(locked) / scale;
  }

  // Interns activate in parent $STONKBROKER (unitValue 0). Do not treat
  // 8888 × 0 − STONK supply as an intern mint, and never divide by zero.
  if (!(conf.unitValue > 0)) {
    return { totalBurnTokens: 0, equivalentBrokersBurnt: 0 };
  }

  const nativeBurn = Math.max(0, (conf.maxSupply * conf.unitValue) - currentSupply);
  const totalBurnTokens = nativeBurn + deadBalance + lockedBalance;

  const equivalentBrokersBurnt = totalBurnTokens / conf.unitValue;
  return { totalBurnTokens: Math.round(totalBurnTokens), equivalentBrokersBurnt: parseFloat(equivalentBrokersBurnt.toFixed(2)) };
}

async function getOwnershipStats(conf, equivBurnt, previousData) {
  // How many of the collection sit in the AMM vault. An ERC-721 balanceOf is a
  // plain token count, so no decimal scaling applies here.
  let ammVaultNfts = 0;
  if (conf.nftCa && conf.ammCa) {
    try {
      const bals = await gg.balances(conf.nftCa, [conf.ammCa]);
      const held = bals.get(conf.ammCa.toLowerCase());
      if (held === null || held === undefined) {
        console.warn(`[warn] AMM vault balance unknown for ${conf.ticker}`);
      } else {
        ammVaultNfts = Number(held);
      }
    } catch (e) {
      console.warn(`[warn] AMM vault balance for ${conf.ticker}: ${e.message}`);
    }
  }

  let rawNftHolders;
  let nftHoldersCarried = false;
  try {
    rawNftHolders = await fetchTokenHoldersSafe(conf.nftCa);
  } catch (e) {
    // Intern NFT is not in gg-index until seeds + backfill land. Throwing
    // here used to abort the whole intern rebuild and republish the empty stub.
    const prevHolders = Number(previousData?.ownership?.nftHolders);
    const msg = String(e.message);
    if (conf.yieldMode === "intern_clockin" && INDEX_NOT_READY.test(msg)) {
      console.warn(`[warn] intern NFT holders via gg-index: ${msg}`);
      rawNftHolders = prevHolders || 0;
      nftHoldersCarried = true;
    } else if (prevHolders > 0) {
      // A holder-fold blip used to abort the whole project. The carried
      // snapshot then kept every series, including Card Wall pulls, on the
      // last good day.
      console.warn(`[warn] ${conf.ticker} NFT holders: ${msg}; keeping ${prevHolders}`);
      rawNftHolders = prevHolders;
      nftHoldersCarried = true;
    } else if (INDEX_NOT_READY.test(msg)) {
      // First launch, before the index has backfilled this contract. Aborting
      // here republishes the empty stub and hides the vault that is already live.
      console.warn(`[warn] ${conf.ticker} NFT holders: ${msg}; fold not ready`);
      rawNftHolders = null;
      nftHoldersCarried = true;
    } else {
      throw e;
    }
  }
  if (conf.nftCa && conf.ticker === "STOKED" && (rawNftHolders == null || nftHoldersCarried)) {
    try {
      rawNftHolders = await countNftHolders(rpc, conf.nftCa);
      nftHoldersCarried = false;
      console.log(`  moods NFT holders from the chain: ${rawNftHolders}`);
    } catch (e) {
      console.warn(`[warn] moods NFT holders from the chain: ${e.message}`);
    }
  }
  // The AMM vault is a holder in the index fold, but those NFTs are not
  // circulating. Concentration is wallets ÷ (maxSupply − vault), so the
  // vault itself must not sit in the numerator. A carried count is already
  // vault-adjusted; subtracting again would drift it down on every failure.
  if (ammVaultNfts > 0 && !nftHoldersCarried) rawNftHolders = Math.max(0, rawNftHolders - 1);
  const trueUniqueNftHolders = rawNftHolders;

  let rawStonkHolders;
  let tokenHoldersFromIndex = false;
  try {
    rawStonkHolders = await fetchTokenHoldersSafe(conf.tokenCa);
    tokenHoldersFromIndex = true;
  } catch (e) {
    const prevHolders = Number(previousData?.ownership?.stonkHolders || previousData?.ownership?.tokenHolders);
    const msg = String(e.message);
    if (prevHolders > 0) {
      console.warn(`[warn] ${conf.ticker} holders: ${msg}; keeping ${prevHolders}`);
      rawStonkHolders = prevHolders;
    } else if (INDEX_NOT_READY.test(msg)) {
      console.warn(`[warn] ${conf.ticker} holders: ${msg}; fold not ready`);
      rawStonkHolders = null;
    } else {
      throw e;
    }
  }
  if (!tokenHoldersFromIndex && conf.tokenCa && conf.ticker === "STOKED") {
    try {
      rawStonkHolders = await countTokenHolders(rpc, conf.tokenCa, conf.genesisBlock || 1);
      console.log(`  moods token holders from the chain: ${rawStonkHolders}`);
    } catch (e) {
      console.warn(`[warn] moods token holders from the chain: ${e.message}`);
    }
  }
  const trueUniqueStonkHolders = rawStonkHolders == null
    ? null
    : (rawStonkHolders > (conf.teamWallets || 0) ? rawStonkHolders - (conf.teamWallets || 0) : 0);

  const circulatingNftSupply = Math.max(0, (conf.maxSupply || 0) - ammVaultNfts);
  const currentMaxSupply = conf.maxSupply;
  const ownershipRatio = circulatingNftSupply > 0 && trueUniqueNftHolders != null
    ? parseFloat(Math.min(100, (trueUniqueNftHolders / circulatingNftSupply) * 100).toFixed(2))
    : (trueUniqueNftHolders == null ? null : 0);

  let histLabels = previousData?.ownership?.historicalGrowth?.labels || [];
  let histData = previousData?.ownership?.historicalGrowth?.data || [];

  // Past points stay as recorded. Do not backfill today's count onto older days.
  // Collapse days that were stored twice, once as M/D and again as ISO, or
  // written out of order. Last value for a day wins.
  {
    const byDay = new Map();
    for (let i = 0; i < histLabels.length; i++) {
      const key = dates.dateKey(histLabels[i]);
      if (!key) continue;
      byDay.set(key, Number(histData[i]) || 0);
    }
    const keys = [...byDay.keys()].sort();
    histLabels = keys;
    histData = keys.map((k) => byDay.get(k));
  }

  const dateStr = dates.utcIso();
  const seriesHolders = conf.yieldMode === "intern_clockin" ? trueUniqueNftHolders : trueUniqueStonkHolders;
  if (seriesHolders != null) {
    if (histLabels.length && dates.dateKey(histLabels[histLabels.length - 1]) === dateStr) {
      histLabels[histLabels.length - 1] = dateStr;
      histData[histData.length - 1] = seriesHolders;
    } else {
      histLabels.push(dateStr);
      histData.push(seriesHolders);
    }
  }

  const ownership = {
    ammVaultNfts, burntNfts: equivBurnt, currentMaxSupply, circulatingNftSupply,
    nftHolders: trueUniqueNftHolders, stonkHolders: trueUniqueStonkHolders,
    tokenHolders: trueUniqueStonkHolders, ownershipRatio,
    historicalGrowth: { labels: histLabels, data: histData }
  };
  // Pool daily closes are stamped once (backfillPrices / priceDays cache).
  // This rebuild used to drop them, which flattened the flywheel again on
  // the next hourly run.
  if (previousData?.ownership?.priceHistory) {
    ownership.priceHistory = previousData.ownership.priceHistory;
  }
  if (Array.isArray(previousData?.ownership?.holderMix)) {
    ownership.holderMix = previousData.ownership.holderMix;
  }
  if (Array.isArray(previousData?.ownership?.underwaterHistory)) {
    ownership.underwaterHistory = previousData.ownership.underwaterHistory;
  }
  return ownership;
}

/** gg-index Transfer fold from first mint. Empty until supply_days is rebuilt. */
async function fetchBurnHistory(projectKey, previous) {
  try {
    const hist = await gg.projectSupplyDaily(projectKey, { days: 365 });
    const labels = [];
    const data = [];
    for (const row of hist?.daily || []) {
      const n = Number(row.burned);
      if (row?.date && Number.isFinite(n) && n > 0) {
        labels.push(String(row.date).slice(0, 10));
        data.push(n);
      }
    }
    if (labels.length) {
      console.log(`  burn history: ${labels[0]} → ${labels[labels.length - 1]} (${labels.length}d)`);
      return { labels, data, source: "gg-index" };
    }
  } catch (e) {
    console.warn(`[warn] ${projectKey} supply daily: ${e.message}`);
  }
  return previous && previous.labels?.length ? previous : null;
}

function growthSeries(previous, today, value) {
  let labels = previous?.ownership?.historicalGrowth?.labels || [];
  let data = previous?.ownership?.historicalGrowth?.data || [];
  const byDay = new Map();
  for (let i = 0; i < labels.length; i++) {
    const key = dates.dateKey(labels[i]);
    if (!key) continue;
    byDay.set(key, Number(data[i]) || 0);
  }
  if (value != null && Number.isFinite(Number(value))) byDay.set(today, Number(value));
  const keys = [...byDay.keys()].sort();
  return { labels: keys, data: keys.map((k) => byDay.get(k)) };
}

/**
 * Holder counts, vault inventory, and the daily row other NFT projects get
 * from the shared path. Mutual Fun does not use that path: its burn is half
 * of each Front-End Load, not `maxSupply * unitValue - supply`. A holder fold
 * that is not ready yet leaves the previous count in place.
 */
async function attachMutualOwnership(conf, built, prev) {
  const prevOwn = prev?.ownership || {};
  let ammVaultNfts = Number(prevOwn.ammVaultNfts) || 0;
  if (conf.nftCa && conf.ammCa) {
    try {
      const bals = await gg.balances(conf.nftCa, [conf.ammCa]);
      const held = bals.get(conf.ammCa.toLowerCase());
      if (held != null) ammVaultNfts = Number(held);
    } catch (e) {
      console.warn(`[warn] mutual fun AMM vault: ${e.message}`);
    }
  }

  let nftHolders = prevOwn.nftHolders ?? null;
  try {
    const raw = await fetchTokenHoldersSafe(conf.nftCa);
    nftHolders = ammVaultNfts > 0 ? Math.max(0, raw - 1) : raw;
  } catch (e) {
    console.warn(`[warn] mutual fun NFT holders: ${e.message}`);
    try {
      const minted = Number(built.seats?.minted) || 0;
      const raw = await countNftHolders(rpc, conf.nftCa, minted > 1 ? { fromId: 1, toId: minted - 1 } : {});
      nftHolders = ammVaultNfts > 0 ? Math.max(0, raw - 1) : raw;
      console.log(`  mutual fun NFT holders from the chain: ${nftHolders}`);
    } catch (chainErr) {
      console.warn(`[warn] mutual fun NFT holders from the chain: ${chainErr.message}`);
    }
  }

  let tokenHolders = prevOwn.tokenHolders ?? prevOwn.stonkHolders ?? null;
  try {
    tokenHolders = await fetchTokenHoldersSafe(conf.tokenCa);
  } catch (e) {
    console.warn(`[warn] mutual fun token holders: ${e.message}`);
    try {
      tokenHolders = await countTokenHolders(rpc, conf.tokenCa, conf.genesisBlock || 1);
      console.log(`  mutual fun token holders from the chain: ${tokenHolders}`);
    } catch (chainErr) {
      console.warn(`[warn] mutual fun token holders from the chain: ${chainErr.message}`);
    }
  }

  const minted = Number(built.seats?.minted) || 0;
  const retired = Number(built.seats?.retired) || 0;
  const outstanding = Math.max(0, minted - retired);
  const circulating = Math.max(0, outstanding - ammVaultNfts);
  const ratio = circulating > 0 && nftHolders != null
    ? parseFloat(Math.min(100, (Number(nftHolders) / circulating) * 100).toFixed(2))
    : (prevOwn.ownershipRatio ?? null);
  const today = dates.utcIso();
  const seriesValue = tokenHolders != null ? tokenHolders : null;

  built.ownership = {
    ...built.ownership,
    ammVaultNfts,
    nftHolders,
    tokenHolders,
    stonkHolders: tokenHolders,
    circulatingNftSupply: circulating,
    currentMaxSupply: conf.maxSupply,
    ownershipRatio: ratio,
    burntNfts: retired,
    permanentlyBurntTokens: Number(built.revenue?.burnedTokens) || Number(built.ownership?.permanentlyBurntTokens) || 0,
    burnHistory: built.ownership?.burnHistory || prevOwn.burnHistory || null,
    historicalGrowth: growthSeries(prev, today, seriesValue),
    priceHistory: prevOwn.priceHistory,
    holderMix: prevOwn.holderMix,
    underwater: prevOwn.underwater,
    underwaterHistory: prevOwn.underwaterHistory,
  };
  built.activation = {
    ...built.activation,
    dualBurn: {
      totalBurnTokens: Number(built.revenue?.burnedTokens) || 0,
      equivalentBrokersBurnt: retired,
    },
  };
  built.dailySnapshots = stampMutualSnapshots(prev?.dailySnapshots, built);
  return built;
}

function stampMutualSnapshots(prevSnaps, built) {
  const byDate = new Map();
  for (const s of prevSnaps || []) {
    const k = dates.dateKey(s?.date);
    if (k) byDate.set(k, { ...s });
  }
  const burn = built.ownership?.burnHistory;
  const burnAt = new Map();
  (burn?.labels || []).forEach((d, i) => burnAt.set(dates.dateKey(d), Number(burn.data?.[i]) || 0));
  const act = built.activation?.history || {};
  const activeAt = new Map();
  (act.labels || []).forEach((d, i) => activeAt.set(dates.dateKey(d), Number(act.cumulative?.[i]) || 0));
  const classes = built.activation?.classHistory || {};
  const classAt = new Map();
  (classes.labels || []).forEach((d, i) => {
    const mix = {};
    for (const id of ["T0", "T1", "T2", "T3", "T4"]) mix[id] = Number(classes.tiers?.[id]?.[i]) || 0;
    classAt.set(dates.dateKey(d), mix);
  });

  const minted = Number(built.seats?.minted) || 0;
  const days = new Set([...burnAt.keys(), ...activeAt.keys(), ...classAt.keys(), ...byDate.keys()]);
  for (const day of days) {
    if (!day) continue;
    const prev = byDate.get(day) || {};
    const active = activeAt.has(day) ? activeAt.get(day) : (prev.activeCount || 0);
    const row = {
      ...prev,
      date: day,
      timestamp: prev.timestamp || Date.parse(`${day}T00:00:00Z`),
      totalBurn: burnAt.has(day) ? burnAt.get(day) : (prev.totalBurn || 0),
      activeCount: active,
      percentActivated: minted > 0 ? +((active / minted) * 100).toFixed(2) : (prev.percentActivated || 0),
    };
    if (classAt.has(day)) row.tierActive = classAt.get(day);
    byDate.set(day, row);
  }

  const today = dates.utcIso();
  const own = built.ownership || {};
  const live = built.activation || {};
  const floorEth = Number(built.market?.nftFloorEth) || 0;
  const ethUsd = Number(built.market?.ethPriceUsd) || 0;
  const px = Number(built.market?.tokenPriceUsd) || 0;
  const prevToday = byDate.get(today) || {};
  byDate.set(today, {
    ...(byDate.get(today) || {}),
    date: today,
    timestamp: Date.now(),
    tokenPriceUsd: px || prevToday.tokenPriceUsd || 0,
    nftFloorEth: floorEth,
    nftFloorUsd: +(floorEth * ethUsd).toFixed(2),
    totalBurn: Number(own.permanentlyBurntTokens) || Number(built.revenue?.burnedTokens) || 0,
    tokenHolders: own.tokenHolders ?? prevToday?.tokenHolders ?? null,
    nftHolders: own.nftHolders ?? prevToday?.nftHolders ?? null,
    ammVaultNfts: own.ammVaultNfts || 0,
    ownershipRatio: own.ownershipRatio ?? prevToday?.ownershipRatio ?? null,
    activeCount: live.activeCount || 0,
    percentActivated: live.percentActivated || 0,
    tierActive: { ...(live.breakdown || {}) },
  });

  return [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-365);
}

function emptyTierWindow() {
  return { act: 0, deact: 0, up: 0 };
}

function blankTierStats() {
  const one = () => ({
    '24h': emptyTierWindow(),
    '7d': emptyTierWindow(),
    '30d': emptyTierWindow(),
    allTime: emptyTierWindow(),
  });
  return { T0: one(), T1: one(), T2: one(), T3: one(), T4: one() };
}

function tierIdFrom(val) {
  if (val === undefined || val === null || val === "") return null;
  const s = String(val);
  if (/^T[0-4]$/i.test(s)) return s.toUpperCase();
  const n = Number(s);
  if (Number.isInteger(n) && n >= 0 && n <= 4) return `T${n}`;
  return null;
}

function bumpTierStat(tierStats, tierId, field, age, oneDay) {
  const row = tierId && tierStats[tierId];
  if (!row || row.allTime[field] == null) return;
  row.allTime[field]++;
  if (age <= oneDay) row["24h"][field]++;
  if (age <= 7 * oneDay) row["7d"][field]++;
  if (age <= 30 * oneDay) row["30d"][field]++;
}

function parseActivationLog(log) {
  const topics = log.topics && Array.isArray(log.topics) ? log.topics.filter((t) => t !== null) : [];
  if (!topics.length) return null;
  try {
    return iface.parseLog({ topics, data: log.data || "0x" });
  } catch {
    return null;
  }
}

/** When the public RPC 403s, still publish live burn + activeCount from gg-index. */
async function fetchActivationsFromIndex(projectKey, conf) {
  const t = await gg.activations(projectKey);
  let dualBurn = { totalBurnTokens: 0, equivalentBrokersBurnt: 0 };
  try {
    dualBurn = await getTrueDeflationStats(conf);
  } catch (e) {
    console.warn(`[warn] ${projectKey}: burn stats: ${e.message}`);
  }
  const breakdown = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0 };
  if (t?.by_tier && typeof t.by_tier === "object") {
    for (const [k, v] of Object.entries(t.by_tier)) {
      const id = /^T/i.test(String(k)) ? String(k).toUpperCase() : `T${k}`;
      if (breakdown[id] != null) breakdown[id] = Number(v) || 0;
    }
  }
  const fromTiers = Object.values(breakdown).reduce((s, n) => s + n, 0);
  const activeCount = Number(t?.active) || fromTiers;
  console.warn(`[warn] ${projectKey}: activations from gg-index (RPC logs unavailable); activeCount is an upper bound`);
  return {
    activeCount,
    activeHolders: null,
    breakdown,
    percentActivated: +((activeCount / conf.maxSupply) * 100).toFixed(2),
    totalSupply: conf.maxSupply,
    tierStats: blankTierStats(),
    history: { labels: [], dailyActivations: [], dailyDeactivations: [], cumulative: [], cumulativeGross: [] },
    dualBurn,
    activeTokenTiers: {},
  };
}

async function fetchActivations(projectKey, conf) {
  let activationLogs;
  let transferLogs = [];
  try {
    activationLogs = await fetchAllLogs(projectKey, conf.activationCa, conf.genesisBlock);

    // Cached under a separate projectKey: fetchAllLogs derives its cache file
    // from that argument, so reusing `projectKey` here would have the NFT
    // transfers overwrite the activation log cache on every run.
    transferLogs = conf.deactivateOnTransfer
      ? (await fetchAllLogs(`${projectKey}_nft`, conf.nftCa, conf.genesisBlock, TRANSFER_TOPIC))
          .map(l => ({ ...l, __nftTransfer: true }))
      : [];
  } catch (e) {
    console.warn(`[warn] ${projectKey}: activation logs: ${e.message}`);
    try {
      return await fetchActivationsFromIndex(projectKey, conf);
    } catch (e2) {
      console.warn(`[warn] ${projectKey}: gg-index activations: ${e2.message}`);
      throw e;
    }
  }

  const mergedLogs = mergeChronological(activationLogs, transferLogs);
  const activeBrokers = new Map(); 
  const dailyData = {};
  const now = Math.floor(Date.now() / 1000);
  const oneDay = 86400;

  const tierStats = blankTierStats();

  let minTs = now;
  let internFeePaid = 0;

  for (const log of mergedLogs) {
    let ts = log.timeStamp || log.timestamp;
    ts = ts ? (ts.toString().startsWith("0x") ? parseInt(ts, 16) : parseInt(ts, 10)) : 0;
    if (ts > 0 && ts < minTs) minTs = ts;
    const age = now - ts;

    try {
      const topics = log.topics && Array.isArray(log.topics) ? log.topics.filter(t => t !== null) : [];

      let tokenId, isAct = false, isDeact = false, isUpgrade = false, tierId = null, fromTierId = null, parsed = null;

      if (log.__nftTransfer) {
          // A 721 indexes from/to/tokenId, so anything without 4 topics is an
          // ERC-20 sharing the signature hash -- not a broker moving.
          if (topics.length !== 4) continue;
          const from = topicToAddr(topics[1]);
          const to = topicToAddr(topics[2]);
          // A mint cannot follow an activation, and a leg in or out of the
          // activation contract is protocol custody rather than an owner
          // leaving. Neither is a deactivation.
          if (from === ZERO_ADDR) continue;
          if (from === conf.activationCa || to === conf.activationCa) continue;

          tokenId = BigInt(topics[3]).toString();
          const prev = activeBrokers.get(tokenId);
          // Only an *active* broker can deactivate. This also makes the pass
          // idempotent for projects that emit a real Deactivated event: the
          // event clears the entry first, so the sale that follows is a no-op
          // rather than a second deduction.
          if (!prev) continue;
          // Same transaction as the activation itself: contracts that move the
          // token as part of activating would otherwise deactivate instantly.
          if (prev.tx && prev.tx === log.transactionHash) continue;

          tierId = prev.t;
          activeBrokers.delete(tokenId);
          isDeact = true;
      } else {
          parsed = parseActivationLog(log);
          if (!parsed) continue;

          tokenId = parsed.args.tokenId.toString();
          const evName = String(parsed.name || "");
          isUpgrade = evName === "ActivationUpgraded" || evName === "TierUpgraded" || evName.includes("Upgraded");
          isAct = evName === "Activated" || isUpgrade;
          isDeact = evName === "ActivationCleared" || evName === "Deactivated" || evName === "ActivationVoided" || evName.includes("Deact") || evName.includes("Void");

          if (isAct) {
            const prev = activeBrokers.get(tokenId);
            const tierVal = parsed.args.toTier !== undefined ? parsed.args.toTier : (parsed.args.newTier !== undefined ? parsed.args.newTier : parsed.args.tier);
            tierId = tierIdFrom(tierVal);
            fromTierId = tierIdFrom(parsed.args.fromTier !== undefined ? parsed.args.fromTier : parsed.args.from) || prev?.t || null;
            if (tierId) {
                const owner = parsed.args.owner ? String(parsed.args.owner).toLowerCase() : null;
                // Same-tx multi-hop (T0→T1→…→T4) lands as several upgrade
                // logs. Process them in logIndex order so each toTier counts.
                activeBrokers.set(tokenId, { t: tierId, ts: ts, tx: log.transactionHash, owner });
            }
            if (projectKey === "interns" && parsed.args.feePaid != null) {
              internFeePaid += Number(parsed.args.feePaid) / 1e18;
            }
          }
          else if (isDeact) {
            tierId = activeBrokers.has(tokenId) ? activeBrokers.get(tokenId).t : null;
            activeBrokers.delete(tokenId);
          }
      }

      if (isAct || isDeact) {
          if (isUpgrade) {
            // Reaching a higher tier is an activation at the new rung, not a
            // sale. Deact stays reserved for transfer / clear / void.
            bumpTierStat(tierStats, tierId, "act", age, oneDay);
            if (fromTierId && fromTierId !== tierId) {
              bumpTierStat(tierStats, fromTierId, "up", age, oneDay);
            }
          } else if (tierId) {
            if (isAct) bumpTierStat(tierStats, tierId, "act", age, oneDay);
            if (isDeact) bumpTierStat(tierStats, tierId, "deact", age, oneDay);
          }

          // Daily net-active must not count upgrades: T0→T4 in one tx is
          // still one live broker. That climb used to push cumulative past
          // activeCount (Mancer 1873 vs 1711).
          const dateStr = dates.utcIsoFromTs(ts) || dates.utcIso();
          const dayTs = dates.utcMidnightSec(new Date((ts > 0 ? ts : now) * 1000));
          if (!dailyData[dateStr]) dailyData[dateStr] = { activated: 0, deactivated: 0, timestamp: dayTs };
          if (isAct && !isUpgrade) dailyData[dateStr].activated++;
          if (isDeact) dailyData[dateStr].deactivated++;
      }
    } catch (e) { }
  }

  const firstTs = Object.values(dailyData).reduce((m, d) => Math.min(m, d.timestamp || now), now);
  let currentTs = dates.utcMidnightSec(new Date(firstTs * 1000));
  const endTs = dates.utcMidnightSec();
  while (currentTs <= endTs) {
      const dateStr = dates.utcIsoFromTs(currentTs);
      if (!dailyData[dateStr]) dailyData[dateStr] = { activated: 0, deactivated: 0, timestamp: currentTs };
      currentTs += 86400;
  }

  const sortedDates = Object.keys(dailyData).sort((a, b) => dailyData[a].timestamp - dailyData[b].timestamp);

  const allLabels = [];
  const allAct = [];
  const allDeact = [];
  const allCum = [];
  const allGross = [];
  let runningActive = 0, runningGross = 0;

  for (const dateStr of sortedDates) {
      const d = dailyData[dateStr];
      allLabels.push(dateStr);
      allAct.push(d.activated);
      allDeact.push(d.deactivated);
      runningActive += (d.activated - d.deactivated);
      runningGross += d.activated;
      allCum.push(runningActive);
      allGross.push(runningGross);
  }

  // Rebase so the last point equals the live set. Dropped ts=0 logs or a
  // same-tx guard can leave a few units of drift; the chart should still
  // agree with Total Active Units.
  const drift = activeBrokers.size - runningActive;
  const aligned = drift === 0 ? allCum : allCum.map((v) => v + drift);

  const keep = 365;
  const start = Math.max(0, allLabels.length - keep);
  const history = {
    labels: allLabels.slice(start),
    dailyActivations: allAct.slice(start),
    dailyDeactivations: allDeact.slice(start),
    cumulative: aligned.slice(start),
    cumulativeGross: allGross.slice(start),
  };

  const breakdown = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0 };
  const activeOwners = new Set();
  for (const val of activeBrokers.values()) {
    if (breakdown[val.t] !== undefined) breakdown[val.t]++;
    if (val.owner && val.owner !== ZERO_ADDR) activeOwners.add(val.owner);
  }
  let activeHolders = activeOwners.size;
  if (activeBrokers.size && activeHolders === 0) {
    try {
      activeHolders = await countUniqueNftOwners(conf.nftCa, [...activeBrokers.keys()]);
    } catch (e) {
      console.warn(`[warn] ${projectKey}: ownerOf scan: ${e.message}`);
      activeHolders = null;
    }
  }

  let dualBurn = { totalBurnTokens: 0, equivalentBrokersBurnt: 0 };
  try {
    if (projectKey === "interns") {
      const t0 = Number(conf.tiers?.[0]?.reqTokens) || 3333;
      const burnt = internFeePaid * 0.5;
      dualBurn = {
        totalBurnTokens: Math.round(burnt),
        equivalentBrokersBurnt: t0 > 0 ? parseFloat((burnt / t0).toFixed(2)) : 0,
      };
    } else {
      dualBurn = await getTrueDeflationStats(conf);
    }
  } catch (e) {
    console.warn(`[warn] ${projectKey}: burn stats: ${e.message}`);
  }

  return { 
    activeCount: activeBrokers.size,
    activeHolders,
    breakdown, 
    percentActivated: +((activeBrokers.size / conf.maxSupply) * 100).toFixed(2), 
    totalSupply: conf.maxSupply, 
    tierStats, 
    history, 
    dualBurn,
    // `tx` is bookkeeping for the same-transaction guard, not payload. Left in
    // it would add a 66-char hash per active token to every hourly commit.
    activeTokenTiers: Object.fromEntries([...activeBrokers].map(([id, v]) => [id, { t: v.t, ts: v.ts }])) 
  };
}

const RARITY_OF_SEL = ethers.id("rarityOf(uint256)").slice(0, 10);
const ACTIVATIONS_SEL = ethers.id("activations(uint256)").slice(0, 10);
const ACTIVE_COUNT_SEL = ethers.id("activeCount()").slice(0, 10);
// SoftStakingVault. Verified against live logs: Activated is sparse,
// TierUpgraded is the wall-level climb, ActivationVoided is the exit.
const CARDWALL_ACTIVATED = "0x4e4f107f0e9557eb4a56fbc0e0697242ee73b7aa9002ceb8c344bdaf2f5d0930";
const CARDWALL_UPGRADED = "0x8b603787383a028fae5b767c11e41bc8f2c9720dd4a008fd3f59d0c7deea7f10";
const CARDWALL_VOIDED = "0x8d1c3f912b90cde417a26c3081730b53855bd9e8fd8b9fd236efe54d01199c9c";
const CARDWALL_REWARD_PAID = "0x56a43be815d86b39dc4d398124c956790410b5e9cf70d477de0299f25fc18313";
const OWNER_OF_SEL = ethers.id("ownerOf(uint256)").slice(0, 10);

async function countUniqueNftOwners(nftCa, tokenIds) {
  const ids = (tokenIds || []).filter(Boolean);
  if (!nftCa || !ids.length) return 0;
  const raw = await rpc.calls(ids.map((id) => ({ to: nftCa, data: OWNER_OF_SEL + encodeUint(id) })));
  const owners = new Set();
  for (const word of raw) {
    const a = decodeAddr(word);
    if (a && a !== ZERO_ADDR) owners.add(a);
  }
  return owners.size;
}

/** activations(uint256) is (owner, stage, timestamp). Owner is word 0. */
function readVaultSlot(raw) {
  if (!raw || raw === "0x") return { owner: null, stage: 0 };
  const body = String(raw).replace(/^0x/, "");
  const owner = decodeAddr("0x" + body.slice(0, 64));
  const stage = Number(decodeUint(raw, 1) ?? 0n);
  return { owner, stage: Number.isFinite(stage) ? stage : 0 };
}

function wallTier(stage) {
  if (!(stage >= 0)) return null;
  if (stage > 4) return "T4";
  return `T${stage}`;
}

/**
 * Card Wall stakes live in SoftStakingVault. rarityOf never changes, so a
 * rarity mix cannot show a wall-level upgrade. Activated, TierUpgraded, and
 * ActivationVoided are the flow. The vault scan is who is staked right now.
 */
async function fetchCardWallLiveActivations(conf, prevActivation = {}) {
  const n = conf.maxSupply;
  const rarityFile = path.join(__dirname, "cache", "cardwall_rarity.json");
  let rarities = null;
  try {
    const rows = JSON.parse(fs.readFileSync(rarityFile, "utf8"));
    if (Array.isArray(rows) && rows.length === n && rows.every((x) => x >= 0 && x <= 4)) {
      rarities = rows;
    }
  } catch {}

  const calls = [];
  if (!rarities) {
    for (let id = 1; id <= n; id++) {
      calls.push({ to: conf.nftCa, data: RARITY_OF_SEL + encodeUint(id) });
    }
  }
  const rarityOffset = calls.length;
  for (let id = 1; id <= n; id++) {
    calls.push({ to: conf.activationCa, data: ACTIVATIONS_SEL + encodeUint(id) });
  }
  console.log(`  cardwall: scanning ${n} memberships for ${rarities ? "vault" : "rarity + vault"}...`);
  const raw = await rpc.calls(calls);

  if (!rarities) {
    rarities = [];
    for (let i = 0; i < n; i++) {
      rarities.push(Math.min(4, Math.max(0, Number(decodeUint(raw[i]) ?? 0n))));
    }
    fs.mkdirSync(path.dirname(rarityFile), { recursive: true });
    fs.writeFileSync(rarityFile, JSON.stringify(rarities));
  }

  const breakdown = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0 };
  const raritySupply = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0 };
  const tokenRarity = {};
  const activeTokenTiers = {};
  const activeOwners = new Set();
  let active = 0;

  for (let i = 0; i < n; i++) {
    const tierId = `T${rarities[i]}`;
    const tokenId = String(i + 1);
    tokenRarity[tokenId] = tierId;
    raritySupply[tierId]++;
    const slot = readVaultSlot(raw[rarityOffset + i]);
    if (slot.owner && slot.owner !== ZERO_ADDR) {
      const stageId = wallTier(slot.stage) || "T0";
      active++;
      breakdown[stageId]++;
      activeOwners.add(slot.owner);
      activeTokenTiers[tokenId] = { t: stageId, ts: 0 };
    }
  }

  const countRaw = await rpc.calls([{ to: conf.activationCa, data: ACTIVE_COUNT_SEL }]);
  const contractCount = Number(decodeUint(countRaw[0]) ?? 0n);
  if (contractCount && Math.abs(contractCount - active) > 5) {
    console.warn(`[warn] cardwall activeCount()=${contractCount} scan=${active}`);
  }

  const dualBurn = await getTrueDeflationStats(conf);
  const useCount = contractCount > 0 ? contractCount : active;
  const now = Math.floor(Date.now() / 1000);
  let seedEvents = [];
  try {
    seedEvents = await cardWallActivationLogs(conf);
  } catch (e) {
    console.warn(`[warn] cardwall activation logs: ${e.message}`);
  }
  // The stored set used to be star rarity. Comparing it to wall level would
  // record a fake upgrade for every membership on the first run.
  let prevSet = prevActivation.activeTokenTiers || {};
  let overlap = 0;
  let changed = 0;
  for (const id of Object.keys(activeTokenTiers)) {
    if (!prevSet[id]) continue;
    overlap += 1;
    if (prevSet[id].t !== activeTokenTiers[id].t) changed += 1;
  }
  if (overlap > 20 && changed / overlap > 0.3) prevSet = {};
  const { added, flow, tierStats, history } = vaultFlow.observe({
    projectKey: "cardwall",
    prevSet,
    prevFlow: prevActivation.flow,
    seedEvents,
    currSet: activeTokenTiers,
    // Event counts, not the live stock. The pie chart uses `breakdown`.
    liveBreakdown: {},
    liveCount: useCount,
    now,
  });
  const actN = added.filter((e) => e.type === "act").length;
  const deactN = added.filter((e) => e.type === "deact").length;
  console.log(`  cardwall vault: ${useCount} active (${breakdown.T0}/${breakdown.T1}/${breakdown.T2}/${breakdown.T3}/${breakdown.T4} by wall level); hour +${actN}/-${deactN}; logs ${seedEvents.length}`);

  return {
    activeCount: useCount,
    activeHolders: activeOwners.size,
    breakdown,
    raritySupply,
    percentActivated: +((useCount / conf.maxSupply) * 100).toFixed(2),
    totalSupply: conf.maxSupply,
    tierStats,
    history,
    dualBurn,
    activeTokenTiers,
    flow,
  };
}

const CARDWALL_VAULT_LOGS = path.join(__dirname, "cache", "cardwall_vault_logs.json");
const CARDWALL_LOG_TOPICS = [CARDWALL_ACTIVATED, CARDWALL_UPGRADED, CARDWALL_VOIDED, CARDWALL_REWARD_PAID];
let cardWallVaultMemo = null;
// run() arms this so a cold vault backfill cannot eat the whole job. Past the
// deadline the cursor is kept and the next hour resumes; data.json still publishes.
let fetchDeadline = Infinity;

function readCardWallVaultCache() {
  try {
    const saved = JSON.parse(fs.readFileSync(CARDWALL_VAULT_LOGS, "utf8"));
    if (saved && Array.isArray(saved.logs) && Number.isFinite(Number(saved.toBlock))) {
      return { toBlock: Number(saved.toBlock), logs: saved.logs };
    }
  } catch {}
  return { toBlock: 0, logs: [] };
}

function writeCardWallVaultCache(toBlock, logs) {
  fs.mkdirSync(path.dirname(CARDWALL_VAULT_LOGS), { recursive: true });
  const tmp = `${CARDWALL_VAULT_LOGS}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ toBlock, logs }));
  fs.renameSync(tmp, CARDWALL_VAULT_LOGS);
}

/**
 * Activation events and RewardPaid, one eth_getLogs, cached by block.
 *
 * Genesis is ~38M and head is ~84M, so an uncached walk is ~460 windows of
 * 100k blocks — and this used to run twice (flow, then staking) with no
 * progress line. The hourly job died in that silent stretch, before
 * writeData, so nothing from the run was committed. Slices checkpoint into
 * the Actions cache; the next hour resumes instead of starting over.
 */
async function loadCardWallVaultLogs(conf) {
  // Staking reads the same logs as the vault flow. A failed slice must not
  // be walked a second time in this process.
  if (cardWallVaultMemo) return cardWallVaultMemo;
  const saved = readCardWallVaultCache();
  let logs = saved.logs;
  let cursor = saved.toBlock >= conf.genesisBlock ? saved.toBlock : conf.genesisBlock - 1;
  const head = await rpc.blockNumber();
  await blockTime.ensureRange(rpc, Math.max(conf.genesisBlock, cursor), head);
  let from = cursor + 1;
  if (from > head) {
    cardWallVaultMemo = { logs, cursor: head, head };
    return cardWallVaultMemo;
  }

  if (saved.toBlock < conf.genesisBlock) {
    console.log(`  cardwall vault logs: backfill ${from} → ${head}`);
  }
  const SLICE = 2_000_000;
  while (from <= head) {
    if (Date.now() > fetchDeadline) {
      process.stdout.write("\n");
      console.warn(`[warn] cardwall vault logs: pausing backfill at block ${cursor} so this hour can publish`);
      break;
    }
    const to = Math.min(from + SLICE - 1, head);
    try {
      const fresh = await rpc.getLogs({
        address: conf.activationCa,
        fromBlock: from,
        toBlock: to,
        topics: [CARDWALL_LOG_TOPICS],
      }, (at, _end, n) => {
        process.stdout.write(`\r    cardwall vault: block ${at}/${head}, ${logs.length + n} logs   `);
      });
      logs = logs.concat(fresh);
      cursor = to;
      writeCardWallVaultCache(cursor, logs);
      from = to + 1;
    } catch (e) {
      process.stdout.write("\n");
      console.warn(`[warn] cardwall vault logs stopped at block ${cursor}: ${e.message}`);
      break;
    }
  }
  process.stdout.write(
    `\r    cardwall vault: ${logs.length} logs through block ${cursor}`.padEnd(72) + "\n",
  );
  cardWallVaultMemo = { logs, cursor, head };
  return cardWallVaultMemo;
}

/**
 * Activated, TierUpgraded, and ActivationVoided since genesis. Replay order
 * so a void knows the level being left. Transfers are not a stand-in: a sale
 * of a staked membership already emits the void, and a buy is not an upgrade.
 */
async function cardWallActivationLogs(conf) {
  const { logs } = await loadCardWallVaultLogs(conf);
  const flowLogs = logs.filter((log) => {
    const topic0 = (log.topics?.[0] || "").toLowerCase();
    return topic0 === CARDWALL_ACTIVATED || topic0 === CARDWALL_UPGRADED || topic0 === CARDWALL_VOIDED;
  });
  flowLogs.sort((a, b) => {
    const ba = parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16);
    if (ba) return ba;
    return logNum(a.logIndex) - logNum(b.logIndex);
  });

  const stage = new Map();
  const events = [];
  for (const log of flowLogs) {
    const topic0 = (log.topics?.[0] || "").toLowerCase();
    const id = BigInt(log.topics[1]).toString();
    const ts = blockTime.at(parseInt(log.blockNumber, 16));
    if (!(ts > 0)) continue;
    if (topic0 === CARDWALL_ACTIVATED) {
      const t = wallTier(Number(decodeUint(log.data, 0) ?? 0n)) || "T0";
      stage.set(id, t);
      events.push({ ts, id, type: "act", t });
    } else if (topic0 === CARDWALL_UPGRADED) {
      const from = wallTier(Number(decodeUint(log.data, 0) ?? 0n));
      const to = wallTier(Number(decodeUint(log.data, 1) ?? 0n));
      if (from) stage.set(id, from);
      if (to) stage.set(id, to);
      if (from && to && from !== to) events.push({ ts, id, type: "up", t: to, from });
    } else if (topic0 === CARDWALL_VOIDED) {
      const t = stage.get(id) || null;
      stage.delete(id);
      events.push({ ts, id, type: "deact", t });
    }
  }
  return events;
}

/**
 * RewardPaid in $WALL. This is the Anvil stream members actually receive
 * (swap fees and interest), separate from slab rain and from gacha receipts.
 */
async function fetchCardWallStaking(conf, tokenPriceUsd) {
  const price = Number(tokenPriceUsd) || 0;
  const loaded = await loadCardWallVaultLogs(conf);
  const logs = loaded.logs.filter((log) => (log.topics?.[0] || "").toLowerCase() === CARDWALL_REWARD_PAID);
  const now = Math.floor(Date.now() / 1000);
  const cut = now - 30 * 86400;
  const byDay = new Map();
  let usd30 = 0;
  let usdLife = 0;
  let n = 0;
  for (const log of logs) {
    const token = topicToAddr(log.topics?.[3]);
    if (token !== conf.tokenCa) continue;
    const amt = decodeUint(log.data, 0);
    if (amt == null || amt <= 0n) continue;
    const ts = blockTime.at(parseInt(log.blockNumber, 16));
    const usd = (Number(amt) / 1e18) * price;
    if (!(usd > 0)) continue;
    n += 1;
    usdLife += usd;
    if (ts >= cut) usd30 += usd;
    const day = dates.utcIsoFromTs(ts);
    if (day) byDay.set(day, (byDay.get(day) || 0) + usd);
  }
  return {
    usd30: +usd30.toFixed(2),
    usdLife: +usdLife.toFixed(2),
    payments: n,
    byDay,
    caughtUp: loaded.cursor >= loaded.head,
    cursor: loaded.cursor,
  };
}

async function fetchOpenSeaFloorEth(slug) {
  if (!slug) return 0;
  try {
    const res = await fetch(`https://api.opensea.io/api/v2/collections/${slug}/stats`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return 0;
    const j = await res.json();
    const sym = String(j.total?.floor_price_symbol || "ETH").toUpperCase();
    const px = Number(j.total?.floor_price);
    if (!(px > 0)) return 0;
    // RH Machines quotes in USDG. Treating that as ETH would print a 138 ETH floor.
    if (sym !== "ETH" && sym !== "WETH") return 0;
    return px;
  } catch {
    return 0;
  }
}

async function fetchCardWallStarFloors(conf) {
  const empty = { collectionEth: 0, byRarity: [null, null, null, null, null] };
  const slug = conf.openseaSlug;
  if (!slug) return empty;

  const statsEth = await fetchOpenSeaFloorEth(slug);

  const headers = { accept: "application/json" };
  const key = process.env.OPENSEA_API_KEY;
  if (key) headers["x-api-key"] = key;
  // Listings need a key. Collection stats do not — that is how Coattail gets a
  // real 0.067 ETH floor instead of 36,750 × token × 1.10 / ETH.

  const listed = [];
  let next = null;
  const maxPages = key ? 15 : 0;
  const limit = key ? 50 : 1;

  try {
    for (let page = 0; page < maxPages; page++) {
      const q = new URL(`https://api.opensea.io/api/v2/listings/collection/${slug}/best`);
      q.searchParams.set("limit", String(limit));
      if (next) q.searchParams.set("next", next);
      const res = await fetch(q, { headers });
      if (!res.ok) {
        if (page === 0) console.warn(`[warn] OpenSea listings ${res.status}; using collection stats floor`);
        break;
      }
      const j = await res.json();
      const rows = Array.isArray(j.listings) ? j.listings : [];
      for (const L of rows) {
        const id = L.protocol_data?.parameters?.offer?.[0]?.identifierOrCriteria;
        const wei = L.price?.current?.value;
        if (id == null || !wei) continue;
        listed.push({ id: Number(id), eth: Number(wei) / 1e18 });
      }
      next = j.next || null;
      if (!next || rows.length === 0) break;
      await sleep(250);
    }
  } catch (e) {
    console.warn(`[warn] OpenSea floors: ${e.message}`);
  }

  const byRarity = [null, null, null, null, null];
  if (listed.length && conf.nftCa) {
    const rarityCalls = listed.map((row) => ({
      to: conf.nftCa,
      data: RARITY_OF_SEL + encodeUint(row.id),
    }));
    const raw = await rpc.calls(rarityCalls);
    listed.forEach((row, i) => {
      const r = Number(decodeUint(raw[i]) ?? 0n);
      if (r < 0 || r > 4) return;
      if (byRarity[r] == null || row.eth < byRarity[r]) byRarity[r] = row.eth;
    });
  }

  const listingMin = listed.length ? Math.min(...listed.map((r) => r.eth)) : 0;
  const collectionEth = statsEth || listingMin;
  if (collectionEth > 0) {
    console.log(
      `  ${slug} floor ${collectionEth.toFixed(3)} ETH` +
        (listed.length ? `; stars ${byRarity.map((v) => (v == null ? "—" : v.toFixed(3))).join(" / ")}` : " (OpenSea stats)"),
    );
  }
  return { collectionEth, byRarity };
}

const STAR_MARKS = ["★", "★★", "★★★", "★★★★", "★★★★★"];

async function fetchOpenSeaGraphql(query) {
  const res = await fetch("https://gql.opensea.io/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: "https://opensea.io",
      "user-agent": "Mozilla/5.0",
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`opensea graphql ${res.status}`);
  const body = await res.json();
  if (body.errors?.length && !body.data) throw new Error(body.errors[0].message);
  return body.data || {};
}

function listedEth(node) {
  const token = node?.items?.[0]?.bestListing?.pricePerItem?.token;
  const unit = Number(token?.unit);
  const sym = String(token?.symbol || "ETH").toUpperCase();
  if (!(unit > 0) || (sym !== "ETH" && sym !== "WETH")) return null;
  return unit;
}

function mergeStarSlots(primary, fallback) {
  const out = [null, null, null, null, null];
  for (let i = 0; i < 5; i++) {
    const a = Number(primary?.[i]);
    const b = Number(fallback?.[i]);
    if (a > 0) out[i] = a;
    else if (b > 0) out[i] = b;
  }
  return out;
}

function starQuery(slug, marks) {
  return `collectionItems(
      collectionSlug: "${slug}",
      sort: { by: PRICE, direction: ASC },
      limit: 1,
      filter: { isListed: true, attributes: [{ traitType: "Rarity", values: ["${marks}"] }] }
    ) { items { bestListing { pricePerItem { token { unit symbol } } } } }`;
}

/** Cheapest OpenSea listing at each Card Wall star rating. rarityOf 0 is one star. */
async function fetchStarFloorsGraphql(slug) {
  let last = new Error("empty star floors");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const parts = STAR_MARKS.map((marks, i) => `s${i}: ${starQuery(slug, marks)}`).join("\n");
      const data = await fetchOpenSeaGraphql(`query { ${parts} }`);
      const stars = STAR_MARKS.map((_, i) => listedEth(data[`s${i}`]));
      if (stars.filter((v) => Number(v) > 0).length === 5) return stars;
      if (stars.some((v) => Number(v) > 0)) {
        const filled = await fillStarFloorsOneByOne(slug, stars);
        if (filled.some((v) => Number(v) > 0)) return filled;
      }
      last = new Error("star floors came back empty");
    } catch (e) {
      last = e;
    }
    if (attempt < 2) await sleep(800 * (attempt + 1));
  }
  const filled = await fillStarFloorsOneByOne(slug, [null, null, null, null, null]);
  if (filled.some((v) => Number(v) > 0)) return filled;
  throw last;
}

async function fillStarFloorsOneByOne(slug, stars) {
  const out = stars.slice(0, 5);
  while (out.length < 5) out.push(null);
  for (let i = 0; i < STAR_MARKS.length; i++) {
    if (Number(out[i]) > 0) continue;
    try {
      const data = await fetchOpenSeaGraphql(`query { s: ${starQuery(slug, STAR_MARKS[i])} }`);
      const px = listedEth(data.s);
      if (px > 0) out[i] = px;
    } catch (e) {
      console.warn(`[warn] cardwall ${i + 1}-star floor: ${e.message}`);
    }
    await sleep(300);
  }
  return out;
}

/** Same five floors via the listings API the collection-floor call already uses. */
async function fetchStarFloorsRest(slug) {
  const key = process.env.OPENSEA_API_KEY;
  const stars = [null, null, null, null, null];
  if (!key || !slug) return stars;
  for (let i = 0; i < STAR_MARKS.length; i++) {
    const q = new URL(`https://api.opensea.io/api/v2/listings/collection/${slug}/best`);
    q.searchParams.set("limit", "1");
    q.searchParams.set("traits", JSON.stringify([{ traitType: "Rarity", value: STAR_MARKS[i] }]));
    try {
      const res = await fetch(q, {
        headers: { accept: "application/json", "x-api-key": key },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        console.warn(`[warn] cardwall ${i + 1}-star listings ${res.status}`);
        continue;
      }
      const j = await res.json();
      const wei = j.listings?.[0]?.price?.current?.value;
      if (wei) stars[i] = Number(wei) / 1e18;
    } catch (e) {
      console.warn(`[warn] cardwall ${i + 1}-star listings: ${e.message}`);
    }
    await sleep(250);
  }
  return stars;
}

/** Cheapest OpenSea asks for a collection slug, lowest USD first. */
async function fetchCollectionFloorListings(slug, limit = 10) {
  const data = await fetchOpenSeaGraphql(`query {
    collectionItems(
      collectionSlug: "${slug}",
      sort: { by: PRICE, direction: ASC },
      limit: ${Number(limit) || 10},
      filter: { isListed: true }
    ) {
      items {
        tokenId
        bestListing { pricePerItem { usd token { unit symbol } } }
      }
    }
  }`);
  const items = data?.collectionItems?.items || [];
  return items.map((it) => {
    const token = it?.bestListing?.pricePerItem?.token || {};
    const usd = Number(it?.bestListing?.pricePerItem?.usd);
    return {
      id: Number(it.tokenId),
      ask: Number(token.unit) || 0,
      symbol: String(token.symbol || ""),
      usd: Number.isFinite(usd) ? usd : 0,
    };
  }).filter((row) => row.id > 0 && row.ask > 0);
}

/** Cheapest OpenSea asks on StonkBrokers, lowest USD first. The floor checker nets these against the TBA. */
async function fetchBrokerFloorListings(limit = 10) {
  return fetchCollectionFloorListings("stonkbrokers-434284142", limit);
}

/** Cheapest OpenSea Intern asks — Intern Finder falls back to these when gg-index listings lag. */
async function fetchInternFloorListings(limit = 25) {
  return fetchCollectionFloorListings("interns", limit);
}

async function fetchCollectionFloorGraphql(slug) {
  const data = await fetchOpenSeaGraphql(`query {
    collectionBySlug(slug: "${slug}") {
      ... on Collection { floorPrice { pricePerItem { token { unit symbol } } } }
    }
  }`);
  const token = data?.collectionBySlug?.floorPrice?.pricePerItem?.token;
  const unit = Number(token?.unit);
  const sym = String(token?.symbol || "ETH").toUpperCase();
  if (!(unit > 0) || (sym !== "ETH" && sym !== "WETH")) return 0;
  return unit;
}

const VAULT_LEDGER_ABI = [
  "function count() view returns (uint256)",
  "function slabOf(uint256 slabId) view returns (tuple(string name, string cert, uint64 costCents, uint40 recordedAt, uint8 custody))",
];

/**
 * Cash-accounting totals from VaultLedger: landed cost in USD cents, custody
 * 0 = still in vault, 1 = delivered to a member, 2 = removed (excluded).
 *
 * Rain ROI uses `deliveredUsd` annualized over the span of delivered slabs
 * and split by rarity rainWeight. That ignores wall-stage and the early-build
 * bonus -- those need the dropper -- so the figure is rarity-only.
 */
async function fetchVaultLedger(address, sevenDaysAgo) {
  const emptyDaily = [0, 0, 0, 0, 0, 0, 0];
  const empty = {
    count: 0, vaultedCount: 0, deliveredCount: 0, removedCount: 0,
    volumeUsd: 0, vaultedUsd: 0, deliveredUsd: 0, firstRecordedAt: 0, firstDeliveredAt: 0,
    dailyDelivered: [...emptyDaily], dailyVaulted: [...emptyDaily], dailyDates: [],
    historyDates: [], historyDelivered: [], historyVaulted: [], historyTs: [],
  };
  if (!address || address === ZERO_ADDR) return empty;

  const provider = new ethers.JsonRpcProvider("https://rpc.mainnet.chain.robinhood.com");
  const ledger = new ethers.Contract(address, VAULT_LEDGER_ABI, provider);
  const n = Number(await ledger.count());
  if (!(n > 0) || n > 5000) {
    if (n > 5000) console.warn(`[warn] VaultLedger count ${n} looks unusable; skipping`);
    return { ...empty, count: n };
  }

  const out = { ...empty, count: n, dailyDelivered: [...emptyDaily], dailyVaulted: [...emptyDaily] };
  let firstRecorded = Infinity;
  let firstDelivered = Infinity;
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = sevenDaysAgo || (nowSec - 7 * 86400);
  const oneDay = 86400;
  const hist = new Map();

  const bumpHist = (ts, custody, usd) => {
    if (!(ts > 0)) return;
    const key = dates.utcIsoFromTs(ts);
    if (!key) return;
    if (!hist.has(key)) hist.set(key, { delivered: 0, vaulted: 0, ts });
    const row = hist.get(key);
    if (custody === 1) row.delivered += usd;
    else if (custody === 0) row.vaulted += usd;
  };

  const batch = 40;
  for (let start = 1; start <= n; start += batch) {
    const ids = [];
    for (let id = start; id < start + batch && id <= n; id++) ids.push(id);
    const rows = await Promise.all(ids.map((id) => ledger.slabOf(id)));
    for (const s of rows) {
      const cents = Number(s.costCents);
      const usd = cents / 100;
      const recordedAt = Number(s.recordedAt);
      const custody = Number(s.custody);
      if (recordedAt > 0 && recordedAt < firstRecorded) firstRecorded = recordedAt;
      if (custody === 2) {
        out.removedCount++;
        continue;
      }
      out.volumeUsd += usd;
      if (custody === 1) {
        out.deliveredCount++;
        out.deliveredUsd += usd;
        if (recordedAt > 0 && recordedAt < firstDelivered) firstDelivered = recordedAt;
      } else {
        out.vaultedCount++;
        out.vaultedUsd += usd;
      }
      bumpHist(recordedAt, custody, usd);
      if (recordedAt >= windowStart) {
        const dayIdx = Math.max(0, Math.min(6, Math.floor((recordedAt - windowStart) / oneDay)));
        if (custody === 1) out.dailyDelivered[dayIdx] += usd;
        else if (custody === 0) out.dailyVaulted[dayIdx] += usd;
      }
    }
  }

  out.volumeUsd = +out.volumeUsd.toFixed(2);
  out.vaultedUsd = +out.vaultedUsd.toFixed(2);
  out.deliveredUsd = +out.deliveredUsd.toFixed(2);
  out.dailyDelivered = out.dailyDelivered.map((v) => +v.toFixed(2));
  out.dailyVaulted = out.dailyVaulted.map((v) => +v.toFixed(2));
  out.dailyDates = emptyDaily.map((_, i) => dates.utcIsoFromTs(windowStart + i * oneDay));
  const histKeys = [...hist.keys()].sort();
  if (histKeys.length) {
    const start = dates.utcMidnightSec(new Date(`${histKeys[0]}T00:00:00Z`));
    const end = dates.utcMidnightSec();
    for (let t = start; t <= end; t += 86400) {
      const key = dates.utcIsoFromTs(t);
      if (key && !hist.has(key)) hist.set(key, { delivered: 0, vaulted: 0, ts: t });
    }
  }
  const filledKeys = [...hist.keys()].sort();
  out.historyDates = filledKeys;
  out.historyDelivered = filledKeys.map((k) => +hist.get(k).delivered.toFixed(2));
  out.historyVaulted = filledKeys.map((k) => +hist.get(k).vaulted.toFixed(2));
  out.historyTs = filledKeys.map((k) => hist.get(k).ts);
  out.firstRecordedAt = firstRecorded === Infinity ? 0 : firstRecorded;
  out.firstDeliveredAt = firstDelivered === Infinity ? 0 : firstDelivered;
  return out;
}

function rainAnnualFromLedger(ledger, nowSec = Math.floor(Date.now() / 1000)) {
  const start = ledger.firstDeliveredAt || ledger.firstRecordedAt || nowSec;
  const ageDays = Math.max(1 / 24, (nowSec - start) / 86400);
  const ts = ledger.historyTs || [];
  const delivered = ledger.historyDelivered || [];
  if (ageDays > RAIN_LOOKBACK_DAYS && ts.length) {
    const cutoff = nowSec - RAIN_LOOKBACK_DAYS * 86400;
    let sum = 0;
    for (let i = 0; i < ts.length; i++) {
      if (ts[i] >= cutoff) sum += delivered[i] || 0;
    }
    // Slabs are dated when the vault bought them, not when they rained.
    // A quiet purchase month must not zero out cards already delivered.
    if (sum > 0) {
      return {
        annual: sum * (365 / RAIN_LOOKBACK_DAYS),
        days: RAIN_LOOKBACK_DAYS,
        window: `${RAIN_LOOKBACK_DAYS}d`,
      };
    }
  }
  return {
    annual: (ledger.deliveredUsd || 0) * (365 / ageDays),
    days: ageDays,
    window: "lifetime",
  };
}

function yieldWindowStartSec(now = new Date()) {
  return dates.utcMidnightSec(now) - (YIELD_LOOKBACK_DAYS - 1) * 86400;
}

function yieldSlotMidTs(i, now = new Date()) {
  return yieldWindowStartSec(now) + i * 86400 + 43200;
}

/** UTC calendar day in the current 7-day window, or null if outside it. */
function yieldDayIdx(ts, _sevenDaysAgo, _oneDay) {
  const start = yieldWindowStartSec();
  const sec = Number(ts);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const day = dates.utcMidnightSec(new Date(sec > 1e12 ? sec : sec * 1000));
  const i = Math.floor((day - start) / 86400);
  if (i < 0 || i >= YIELD_LOOKBACK_DAYS) return null;
  return i;
}

function asUsd(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function persistYieldSample(projectKey, _sevenDaysAgo, dailySampleUsd) {
  const dayUsd = {};
  for (let i = 0; i < dailySampleUsd.length; i++) {
    dayUsd[yieldDays.utcKey(yieldSlotMidTs(i))] = dailySampleUsd[i];
  }
  yieldDays.save(yieldDays.merge(yieldDays.load(), projectKey, dayUsd));
}

function persistStreamDays(projectKey, revenue) {
  const n = Math.max(
    (revenue.dailyDates || []).length,
    (revenue.dailyAmm || []).length,
    (revenue.dailySecurityBox || []).length,
    (revenue.dailyLaunchpad || []).length,
  );
  if (!n) return;
  const todayUtc = Date.UTC(
    new Date().getUTCFullYear(),
    new Date().getUTCMonth(),
    new Date().getUTCDate(),
  );
  const dayMap = {};
  for (let i = 0; i < n; i++) {
    const key = revenue.dailyDates?.[i]
      ? dates.dateKey(revenue.dailyDates[i])
      : yieldDays.utcKey(todayUtc / 1000 - (n - 1 - i) * 86400 + 43200);
    dayMap[key] = {
      amm: Number(revenue.dailyAmm?.[i]) || 0,
      box: Number(revenue.dailySecurityBox?.[i]) || 0,
      volume: Number(revenue.dailyLaunchpad?.[i]) || 0,
      tax: Number(revenue.dailyBondingTax?.[i]) || 0,
      dex: Number(revenue.dailyDex?.[i]) || 0,
      dexVolume: Number(revenue.dailyDexVolume?.[i]) || 0,
      smartLp: Number(revenue.dailySmartLp?.[i]) || 0,
      booster: Number(revenue.dailyBooster?.[i]) || 0,
      pairTokens: Number(revenue.dailyPairTokens?.[i]) || 0,
    };
  }
  yieldDays.save(yieldDays.mergeStreams(yieldDays.load(), projectKey, dayMap));
}

function mdFromIso(iso) {
  return dates.chartLabel(iso, false);
}

function isoFromMdLabel(md) {
  const key = dates.dateKey(md);
  return key || null;
}

function ingestHistoryArrays(byIso, prev) {
  const dates = prev?.historyDates || [];
  if (!dates.length) return;
  const cols = [
    ["amm", prev.historyAmm || prev.historyTotalUsd],
    ["paid", prev.historyPaid],
    ["float", prev.historyFloat],
    ["box", prev.historyBox],
    ["volume", prev.historyVolume],
    ["tax", prev.historyTax],
    ["dex", prev.historyDex],
    ["dexVolume", prev.historyDexVolume],
    ["smartLp", prev.historySmartLp],
    ["booster", prev.historyBooster],
    ["pairTokens", prev.historyPairTokens],
    ["books", prev.historyBooks],
    ["holders", prev.historyHolder],
  ];
  for (let i = 0; i < dates.length; i++) {
    const iso = isoFromMdLabel(dates[i]);
    if (!iso) continue;
    const cur = byIso.get(iso) || { date: iso };
    for (const [k, arr] of cols) {
      const n = Number(arr?.[i]);
      if (Number.isFinite(n) && cur[k] == null) cur[k] = n;
    }
    byIso.set(iso, cur);
  }
}

function scaleOracleAmm(usd, cell, yieldMode, scale) {
  const n = Number(usd);
  if (!Number.isFinite(n)) return null;
  const src = cell?.source;
  if (yieldMode === "oracle_wallet" && (src === "native" || src === "chain")) {
    const s = Number(scale) > 0 ? Number(scale) : 1;
    return n * s;
  }
  return n;
}

/**
 * Long revenue series: gg-index first, then the on-disk yield cache / git stitch.
 * Oracle-wallet AMM from chain/native is the unscaled sample; git rows are already scaled.
 */
async function attachRevenueHistory(projectKey, revenue, scale, yieldMode, prevRevenue) {
  if (!revenue) return;
  persistStreamDays(projectKey, revenue);

  const byIso = new Map();
  ingestHistoryArrays(byIso, prevRevenue);
  const local = yieldDays.trailingStreams(yieldDays.load(), projectKey, 365);
  for (const r of local) {
    const cur = byIso.get(r.date) || { date: r.date };
    byIso.set(r.date, { ...cur, ...r });
  }

  let remote = null;
  try {
    remote = await gg.revenueDaily(projectKey, { days: 365 });
  } catch (e) {
    console.warn(`[warn] ${projectKey}: revenue/daily skipped: ${e.message}`);
  }

  const remoteMode = remote?.yield_mode || yieldMode;
  const streamMap = [
    ["amm", "amm"],
    ["paid", "paid"],
    ["float", "float"],
    ["box", "box"],
    ["volume", "volume"],
    ["tax", "tax"],
    ["dex", "dex"],
    ["smart_lp", "smartLp"],
    ["booster", "booster"],
  ];
  for (const d of remote?.daily || []) {
    if (!d?.date) continue;
    const cur = byIso.get(d.date) || { date: d.date };
    const streams = d.streams || {};
    for (const [apiKey, localKey] of streamMap) {
      const cell = streams[apiKey];
      if (!cell || cell.usd == null) continue;
      const usd = scaleOracleAmm(cell.usd, cell, remoteMode, scale);
      if (usd == null) continue;
      // A day that priced one leg and missed the other is not a finished print.
      // Leave a gap so it cannot beat a complete day or draw a short solid bar.
      if (cell.complete === false) {
        cur[`${localKey}Gap`] = true;
        cur[localKey] = null;
        continue;
      }
      // gg-index often publishes 0 for the in-progress (and just-closed) UTC
      // day. That is "not printed yet", not a quiet day — keep the live walk.
      if (!(usd > 0) && Number(cur[localKey]) > 0) continue;
      // Nightshades civ anti-snipe is ~99% of quote. That is curve withhold,
      // not StonkBrokers-kept. Drop remote tax that is a large fraction of
      // the same day's bonding volume.
      if (localKey === "tax") {
        const vol = Number(cur.volume) || 0;
        if (usd > 0 && vol > 0 && usd > vol * 0.2) continue;
      }
      cur[localKey] = usd;
    }
    byIso.set(d.date, cur);
  }

  const dates = [...byIso.keys()].sort();
  if (!dates.length) return;
  const col = (key) => dates.map((d) => {
    const row = byIso.get(d);
    if (row?.[`${key}Gap`]) return null;
    const n = Number(row?.[key]);
    return Number.isFinite(n) ? +n.toFixed(2) : 0;
  });
  const gap = (key) => dates.map((d) => (byIso.get(d)?.[`${key}Gap`] ? 1 : 0));
  revenue.historyDates = dates;
  revenue.historyAmm = col("amm");
  revenue.historyPaid = col("paid");
  revenue.historyFloat = col("float");
  revenue.historyBox = col("box");
  revenue.historyVolume = col("volume");
  revenue.historyTax = col("tax");
  revenue.historyDex = col("dex");
  revenue.historyDexVolume = col("dexVolume");
  revenue.historySmartLp = col("smartLp");
  revenue.historyPairTokens = col("pairTokens");
  revenue.historyBooster = col("booster");
  revenue.historyBooks = col("books");
  revenue.historyHolder = col("holders");
  revenue.historyGapAmm = gap("amm");
  revenue.historyGapPaid = gap("paid");
  revenue.historyGapFloat = gap("float");
  revenue.historyGapBox = gap("box");
  revenue.historyGapVolume = gap("volume");
  revenue.historyGapTax = gap("tax");
  revenue.historyGapDex = gap("dex");
  revenue.historyGapSmartLp = gap("smartLp");
  revenue.historyGapPairTokens = gap("pairTokens");
  revenue.historyGapBooster = gap("booster");
  revenue.historyGapBooks = gap("books");
  revenue.historyTotalUsd = revenue.historyAmm;
}

function cachedYieldSample(projectKey, sevenDaysAgo) {
  const all = yieldDays.load();
  const days = all[projectKey] || {};
  const out = [];
  for (let i = 0; i < YIELD_LOOKBACK_DAYS; i++) {
    const key = yieldDays.utcKey(yieldSlotMidTs(i));
    const usd = days[key];
    // A bare number is the legacy unscaled sample. An object `amm` is the
    // already-scaled network total from persistStreamDays — using it here
    // multiplies Stonk by totalNetworkWeight/oracleWeight a second time.
    const n = typeof usd === "number" ? usd : Number(usd?.sample);
    if (typeof n !== "number" || !Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

async function explorerFetch(url) {
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(25_000),
      });
      if (res.status === 402) {
        console.warn("[warn] Blockscout 402: ETH walk skipped; cached days still apply");
        return { result: [], failed: true };
      }
      if (res.status === 429) { await sleep(3000); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.status === "0") {
        const msg = String(data.message || data.result || "").toLowerCase();
        if (msg.includes("no record") || msg.includes("no transaction")) return { result: [] };
        if (msg.includes("rate") || msg.includes("limit")) { await sleep(3000); continue; }
      }
      return data;
    } catch {
      await sleep(1500 * (i + 1));
    }
  }
  return { result: [], failed: true };
}

/**
 * Page an explorer listing newest-first until it crosses `until`.
 * A short page is not the end of history (status "2" means the indexer is
 * behind). Only an empty page, or crossing `until`, terminates the walk.
 */
async function walkPagesBackTo(urlFor, until, onRow) {
  let page = 1;
  let sawRows = false;
  let reachedWindow = false;
  let incomplete = false;

  while (true) {
    const data = await explorerFetch(urlFor(page));
    if (data?.failed) return "request failed";
    if (data?.status === "2") incomplete = true;

    const txs = (data && Array.isArray(data.result)) ? data.result : [];
    if (txs.length === 0) break;
    sawRows = true;

    let older = false;
    for (const tx of txs) {
      const ts = parseInt(tx.timeStamp || tx.timestamp || 0, 10);
      if (ts < until) { older = true; continue; }
      if (tx.isError === "1" || tx.isError === 1) continue;
      onRow(tx, ts);
    }
    if (older) { reachedWindow = true; break; }

    page++;
    await sleep(200);
  }

  return (sawRows && !reachedWindow && incomplete)
    ? "pages ran out before reaching the start of the window"
    : null;
}

/**
 * Native ETH into the oracle. Prefer gg-index daily inflows when that worker
 * actually has recent complete days. It does not today: `native:flows` last
 * ran 2026-08-27 and cannot backfill pruned state, so the one remaining
 * Blockscout call is this ETH walk (tokens are eth_getLogs). Finished days
 * stay in cache/yield_days.json so later hours only page today's internals.
 */
async function fetchOracleNativeEth(projectKey, oracle, sevenDaysAgo, ethPriceUsd) {
  const oneDay = 86400;
  const nDays = YIELD_LOOKBACK_DAYS;
  const daily = Array(nDays).fill(0);
  const oracleAddr = oracle.toLowerCase();

  try {
    const flows = await gg.nativeFlowsDaily(oracleAddr, { days: nDays + 1 });
    const todayKey = new Date().toISOString().slice(0, 10);
    const usable = [];
    for (const row of flows?.daily || []) {
      const date = String(row.date || "").slice(0, 10);
      if (!date) continue;
      const ts = Math.floor(Date.parse(`${date}T12:00:00Z`) / 1000);
      if (!(ts >= sevenDaysAgo)) continue;
      if (row.complete === false && date !== todayKey) continue;
      usable.push({ ts, usd: asUsd(row.inflow_usd) });
    }
    if (flows?.watched && usable.length >= nDays - 1) {
      for (const { ts, usd } of usable) {
        const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
        if (dayIdx == null || !(usd > 0)) continue;
        daily[dayIdx] += usd;
      }
      persistYieldSample(`${projectKey}:eth`, sevenDaysAgo, daily);
      return { daily, source: "gg-index" };
    }
  } catch (e) {
    console.warn(`[warn] ${projectKey}: native_flows/daily unavailable (${e.message || e}); explorer ETH walk`);
  }

  const cached = cachedYieldSample(`${projectKey}:eth`, sevenDaysAgo);
  let until = sevenDaysAgo;
  if (cached) {
    for (let i = 0; i < nDays - 1; i++) daily[i] = cached[i];
    until = yieldWindowStartSec() + (nDays - 1) * oneDay;
  }

  const reason = await walkPagesBackTo(
    (page) => `${EXPLORER_API}?chain_id=${CHAIN_ID}&module=account&action=txlistinternal&address=${oracleAddr}&page=${page}&offset=1000&sort=desc${BLOCKSCOUT_KEY ? `&apikey=${BLOCKSCOUT_KEY}` : ""}`,
    until,
    (tx, ts) => {
      const fromAddr = (tx.from || "").toLowerCase();
      const toAddr = (tx.to || "").toLowerCase();
      if (!PROTOCOL_CONTRACTS.includes(fromAddr) || toAddr !== oracleAddr) return;
      const eth = Number(tx.value || 0) / 1e18;
      if (!(eth > 0)) return;
      const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
      if (dayIdx == null) return;
      daily[dayIdx] += eth * (ethPriceUsd || 0);
    },
  );

  if (reason && !cached) return { daily, truncated: `txlistinternal oracle: ${reason}` };
  if (!reason || cached) persistYieldSample(`${projectKey}:eth`, sevenDaysAgo, daily);
  return { daily, truncated: reason || null, source: cached ? "explorer+cache" : "explorer" };
}

/**
 * Token transfers OUT of a vault that has no activation contract (no RewardPaid).
 * Card Wall no longer takes this path.
 */
async function fetchVaultTokenOutflows(conf, marketData, sevenDaysAgo, oneDay, sink) {
  const fromBlock = blockTime.blockAt(sevenDaysAgo);
  const toBlock = await rpc.blockNumber();
  let logs;
  try {
    logs = await rpc.getLogs({
      address: conf.tokenCa,
      fromBlock,
      toBlock,
      topics: [TOPIC.transfer, addrTopic(conf.oracleSource), null],
    });
  } catch (e) {
    sink.truncated.push(`vault outflow logs: ${e.message || e}`);
    return;
  }
  for (const log of logs) {
    const amount = decodeUint(log.data, 0);
    if (amount == null || amount <= 0n) continue;
    const ts = blockTime.at(parseInt(log.blockNumber, 16));
    if (ts < sevenDaysAgo) continue;
    const usdVal = (Number(amount) / 1e18) * marketData.tokenPriceUsd;
    if (!(usdVal > 0)) continue;
    const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
    if (dayIdx == null) continue;
    sink.dailyUsdPerWeight[dayIdx] += (usdVal / sink.totalNetworkWeight);
    sink.addSample(usdVal);
    if (sink.dailySampleUsd) sink.dailySampleUsd[dayIdx] += usdVal;
    sink.revenueBreakdown.ammFeesUsd += usdVal;
    sink.revenueBreakdown.dailyAmm[dayIdx] += usdVal;
  }
}

// RewardPaid(uint256 indexed tokenId, address indexed owner, address indexed token, uint256 amount)
const REWARD_PAID_TOPIC = "0x56a43be815d86b39dc4d398124c956790410b5e9cf70d477de0299f25fc18313";

async function creditRewardPaidLogs(conf, marketData, fromSec, creditSample) {
  const price = Number(marketData?.tokenPriceUsd) || 0;
  if (!(price > 0) || !conf.activationCa || !conf.tokenCa) return 0;
  const want = conf.tokenCa.toLowerCase();
  const fromBlock = blockTime.blockAt(fromSec);
  const toBlock = await rpc.blockNumber();
  const logs = await rpc.getLogs({
    address: conf.activationCa,
    fromBlock,
    toBlock,
    topics: [REWARD_PAID_TOPIC],
  });
  let n = 0;
  for (const log of logs) {
    const reward = ("0x" + String(log.topics?.[3] || "").slice(-40)).toLowerCase();
    if (reward !== want) continue;
    const amount = decodeUint(log.data, 0);
    if (amount == null || amount <= 0n) continue;
    const ts = blockTime.at(parseInt(log.blockNumber, 16));
    if (!(ts >= fromSec)) continue;
    const usd = (Number(amount) / 1e18) * price;
    if (!(usd > 0)) continue;
    creditSample(usd, ts, { amm: true });
    n++;
  }
  return n;
}

async function getGlobalYield(projectKey, conf, sevenDaysAgo, activationStats, marketData) {
  const oneDay = 86400;
  const nDays = YIELD_LOOKBACK_DAYS;
  const zeros = () => Array(nDays).fill(0);
  const windowStart = yieldWindowStartSec();
  const dailyDates = [];
  for (let i = 0; i < nDays; i++) {
    dailyDates.push(dates.utcIsoFromTs(windowStart + i * oneDay));
  }

  let totalSampleUsd = 0;
  const dailyUsdPerWeight = zeros();
  const dailySampleUsd = zeros();
  const revenueBreakdown = {
    ammFeesUsd: 0, securityBoxUsd: 0, launchpadUsd: 0, dexFeesUsd: 0,
    launchCreateUsd: 0, bondingFeesUsd: 0, bondingVolumeUsd: 0,
    smartLpUsd: 0, boosterUsd: 0,
    dailyDates,
    dailyAmm: zeros(), dailySecurityBox: zeros(), dailyLaunchpad: zeros(), dailyDex: zeros(),
    dailyDexReward: zeros(), dailyDexVolume: zeros(), dexRewardUsd: 0, dexVolumeUsd: 0,
    dailyBondingTax: zeros(), dailySmartLp: zeros(), dailyBooster: zeros(),
  };

  const truncatedWalks = [];

  let totalNetworkWeight = 0;
  for (const t of conf.tiers) totalNetworkWeight += ((activationStats.breakdown[t.id] || 0) * t.weight);
  if (totalNetworkWeight === 0) totalNetworkWeight = 1;

  function creditSample(usdVal, ts, { perWeight, amm, dex } = {}) {
    if (!(usdVal > 0)) return;
    const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
    if (dayIdx == null) return;
    totalSampleUsd += usdVal;
    dailySampleUsd[dayIdx] += usdVal;
    dailyUsdPerWeight[dayIdx] += usdVal / (perWeight || totalNetworkWeight);
    if (amm) {
      revenueBreakdown.ammFeesUsd += usdVal;
      revenueBreakdown.dailyAmm[dayIdx] += usdVal;
    }
    if (dex) {
      revenueBreakdown.dexFeesUsd += usdVal;
      revenueBreakdown.dailyDex[dayIdx] += usdVal;
    }
  }

  function launchpadDay(ts) {
    return yieldDayIdx(ts, sevenDaysAgo, oneDay);
  }

  function creditLaunchpad(usdVal, ts, bucket) {
    if (!(usdVal > 0)) return;
    const i = launchpadDay(ts);
    if (i == null) return;
    if (bucket === "tax") {
      revenueBreakdown.bondingFeesUsd += usdVal;
      revenueBreakdown.dailyBondingTax[i] += usdVal;
      revenueBreakdown.launchpadUsd += usdVal;
      return;
    }
    if (bucket === "create") {
      revenueBreakdown.launchCreateUsd += usdVal;
      revenueBreakdown.launchpadUsd += usdVal;
      return;
    }
    if (bucket === "booster") {
      revenueBreakdown.boosterUsd += usdVal;
      revenueBreakdown.dailyBooster[i] += usdVal;
      return;
    }
    // Bonding quote volume is swap notional, not protocol-kept revenue.
    revenueBreakdown.bondingVolumeUsd += usdVal;
    revenueBreakdown.dailyLaunchpad[i] += usdVal;
  }

  function quotePriceUsd(quote) {
    if (!quote) return 0;
    if (quote === "ybtc") return tokenPrices.ybtc || tokenPrices.YBTC || 0;
    if (quote === WETH) return marketData.ethPriceUsd || 0;
    if (quote === "usdg") return 1;
    return tokenPrices[quote] || 0;
  }

  async function fetchLaunchpadRevenue() {
    const fromBlock = blockTime.blockAt(sevenDaysAgo);
    const toBlock = await rpc.blockNumber();
    const padByAddr = new Map(SMART_LAUNCH_PADS.map((p) => [p.pad, p]));
    const tradeTopics = [SAFE_BUY_TOPIC, SAFE_SELL_TOPIC, CIV_BUY_TOPIC];

    const tradeLogs = await rpc.getLogs({
      address: SMART_LAUNCH_PADS.map((p) => p.pad),
      fromBlock,
      toBlock,
      topics: [tradeTopics],
    });

    for (const log of tradeLogs) {
      const pad = padByAddr.get((log.address || "").toLowerCase());
      if (!pad) continue;
      const topic0 = (log.topics && log.topics[0] || "").toLowerCase();
      const quoteWei = topic0 === SAFE_SELL_TOPIC
        ? decodeUint(log.data, 3)
        : decodeUint(log.data, 0);
      if (quoteWei == null || quoteWei <= 0n) continue;
      const taxPaid = decodeUint(log.data, 1);
      const taxBps = decodeUint(log.data, 2) || 0n;
      // V2: taxPaid is word 1 and taxBps is word 2. Civ: taxPaid is word 1
      // and word 2 is net quote, not bps — never recompute civ tax from it.
      const taxWei = topic0 === CIV_BUY_TOPIC
        ? (taxPaid || 0n)
        : (taxPaid != null && taxPaid > 0n ? taxPaid : (quoteWei * taxBps) / 10000n);
      const price = quotePriceUsd(pad.quote);
      if (!(price > 0)) continue;
      const ts = blockTime.at(parseInt(log.blockNumber, 16));
      if (ts < sevenDaysAgo) continue;
      const quoteUsd = (Number(quoteWei) / 1e18) * price;
      creditLaunchpad(quoteUsd, ts, "volume");
      const taxUsd = (Number(taxWei) / 1e18) * price;
      if (topic0 === CIV_BUY_TOPIC && taxWei > 0n) {
        // Nightshades Safe Launch withholds ~99% as anti-snipe. That withhold
        // stays in the curve; it is not StonkBrokers-kept. The protocol cut is
        // the 13.33% StockBooster split. Putting the gross tax on the snipe
        // series stacked that 13.33% twice and printed a ~$286k "protocol"
        // bar on launch day.
        const boosterWei = (taxWei * CIV_BOOSTER_BPS) / 10000n;
        creditLaunchpad((Number(boosterWei) / 1e18) * price, ts, "booster");
      } else if (taxUsd > 0) {
        creditLaunchpad(taxUsd, ts, "tax");
      }
    }

    // Stonk Launcher bonding: WETH arriving at the fee router, excluding
    // graduation transfers from the LP locker and tax already counted from
    // pad trade events.
    const padAddrs = new Set(SMART_LAUNCH_PADS.map((p) => p.pad));
    const wethIn = await rpc.getLogs({
      address: WETH,
      fromBlock,
      toBlock,
      topics: [TOPIC.transfer, null, addrTopic(LAUNCH_FEE_ROUTER)],
    });
    for (const log of wethIn) {
      const from = topicAddr(log.topics && log.topics[1]);
      if (from === LP_LOCKER || from === LAUNCH_FEE_ROUTER || padAddrs.has(from)) continue;
      const amount = decodeUint(log.data, 0);
      if (amount == null || amount <= 0n) continue;
      const ts = blockTime.at(parseInt(log.blockNumber, 16));
      if (ts < sevenDaysAgo) continue;
      creditLaunchpad((Number(amount) / 1e18) * (marketData.ethPriceUsd || 0), ts, "tax");
    }
  }

  async function fetchSecurityBoxYield(address) {
    // Safety Deposit Clock In fee router: locker protocol fees (0.5% at lock
    // or 20% of swap-fee collects) from the V3 / V4 / up. lockers. Gross
    // inbound is what the lockers charged; the router then splits 90% to the
    // community Clock-In pot / broker claims and 10% to Smart LP buyback.
    const box = address.toLowerCase();
    const fromBlock = blockTime.blockAt(sevenDaysAgo);
    const toBlock = await rpc.blockNumber();
    const priceOf = (token) => {
      const t = token.toLowerCase();
      if (t === WETH) return marketData.ethPriceUsd || 0;
      if (t === USDG) return 1;
      if (t === (conf.tokenCa || "").toLowerCase()) {
        return marketData.tokenPriceUsd || tokenPrices[t] || 0;
      }
      return tokenPrices[t] || 0;
    };
    const tokens = [...new Set([WETH, USDG, ...Object.keys(TOKEN_TICKERS)].map((a) => a.toLowerCase()))]
      .filter((t) => priceOf(t) > 0);

    const logs = await erc20Transfers(rpc, {
      tokens,
      to: box,
      fromBlock,
      toBlock,
      label: "security-box",
      blockTime,
    });
    for (const log of logs) {
      const price = priceOf(log.token);
      if (!(price > 0) || !(log.amount > 0)) continue;
      const ts = log.timeStamp;
      if (ts < sevenDaysAgo) continue;
      const usdVal = log.amount * price;
      const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
      if (dayIdx == null) continue;
      revenueBreakdown.securityBoxUsd += usdVal;
      revenueBreakdown.dailySecurityBox[dayIdx] += usdVal;
    }
  }


  if (conf.yieldMode === "oracle_wallet") {
      let oracleAmmSampleUsd = 0;
      const dailyOracleAmmSample = zeros();

      // Native ETH at the oracle: gg-index when current, otherwise one
      // explorer walk (cached days are not re-fetched). Tokens never hit
      // Blockscout — that was the 17-walk choke.
      const ethIn = await fetchOracleNativeEth(
        projectKey, conf.oracleSource, sevenDaysAgo, marketData.ethPriceUsd,
      );
      if (ethIn.truncated && !ethIn.daily.some((v) => v > 0)) {
        truncatedWalks.push(ethIn.truncated);
      } else {
        if (ethIn.source) console.log(`  oracle ETH (${ethIn.source})`);
        for (let i = 0; i < nDays; i++) {
          const usd = ethIn.daily[i];
          if (!(usd > 0)) continue;
          const ts = yieldSlotMidTs(i);
          creditSample(usd, ts, { perWeight: conf.oracleWeight });
          oracleAmmSampleUsd += usd;
          dailyOracleAmmSample[i] += usd;
        }
      }

      // ERC-20 into the oracle from any protocol contract, one eth_getLogs.
      const priced = Object.keys(TOKEN_TICKERS).filter((a) => (tokenPrices[a.toLowerCase()] || 0) > 0);
      if (priced.length) {
        try {
          const fromBlock = blockTime.blockAt(sevenDaysAgo);
          const toBlock = await rpc.blockNumber();
          const logs = await rpc.getLogs({
            address: priced,
            fromBlock,
            toBlock,
            topics: [TOPIC.transfer, PROTOCOL_CONTRACTS.map(addrTopic), addrTopic(conf.oracleSource)],
          });
          for (const log of logs) {
            const price = tokenPrices[(log.address || "").toLowerCase()] || 0;
            if (!(price > 0)) continue;
            const amount = decodeUint(log.data, 0);
            if (amount == null || amount <= 0n) continue;
            const ts = blockTime.at(parseInt(log.blockNumber, 16));
            if (ts < sevenDaysAgo) continue;
            const usdVal = (Number(amount) / 1e18) * price;
            if (!(usdVal > 0)) continue;
            const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
            if (dayIdx == null) continue;
            creditSample(usdVal, ts, { perWeight: conf.oracleWeight });
            oracleAmmSampleUsd += usdVal;
            dailyOracleAmmSample[dayIdx] += usdVal;
          }
        } catch (e) {
          truncatedWalks.push(`oracle token logs: ${e.message || e}`);
        }
      }

      const scaleMultiplier = totalNetworkWeight / conf.oracleWeight;
      revenueBreakdown.ammFeesUsd = oracleAmmSampleUsd * scaleMultiplier;
      for (let i = 0; i < nDays; i++) {
          revenueBreakdown.dailyAmm[i] = dailyOracleAmmSample[i] * scaleMultiplier;
      }

      if (projectKey === "stonk" && conf.streams?.securityBox) {
        try {
          await fetchSecurityBoxYield(conf.streams.securityBox);
        } catch (e) {
          truncatedWalks.push(`security box: ${e.message || e}`);
        }
      }
      if (projectKey === "stonk") {
        try {
          await fetchLaunchpadRevenue();
          console.log(
            `  launchpad tax $${(revenueBreakdown.bondingFeesUsd || 0).toFixed(0)} ` +
            `vol $${(revenueBreakdown.bondingVolumeUsd || 0).toFixed(0)} ` +
            `booster $${(revenueBreakdown.boosterUsd || 0).toFixed(0)}`,
          );
        } catch (e) {
          console.warn(`[warn] ${projectKey}: launchpad logs: ${e.message || e}`);
        }
      }
  } 
  else if (conf.yieldMode === "protocol_vault") {
      // Yield paid out of the protocol vault, from the index's RewardPaid
      // totals instead of a paged tokentx walk.
      //
      // This is not an approximation of the old number -- it is the same
      // quantity read from a better source. The tokentx walk asked for every
      // token transfer the vault had ever made and kept the ones whose sender
      // was the vault; RewardPaid is the contract stating outright that it paid
      // a reward, with the token and amount, so nothing has to be inferred from
      // direction. Mancer alone has 15,582 of these.
      //
      // Eight cumulative reads differenced into seven daily buckets, rather
      // than paging thousands of events and bucketing here. The endpoint sums
      // server-side, so each call is small and there is no pagination to get
      // wrong. Day boundaries come from the same anchor table used for log
      // timestamps -- see BlockTime.blockAt.
      // Only where the project HAS an activation contract.
      //
      // Card Wall has a SoftStakingVault now. gg-index still 404s its
      // activations until the catalog lists that vault, so RewardPaid is
      // skipped rather than walked as AMM tokentx -- those are different
      // quantities (pool outflow vs holder yield / rain).
      const hasActivation = conf.activationCa && conf.activationCa !== ZERO_ADDR;

      if (hasActivation) {
        try {
          // Mancer's router update pays swap rewards in WETH (and sometimes
          // USDG), not only in the project token. Those RewardPaid rows were
          // dropped, so the DEX tile stayed on the collector drip.
          const rewardLegs = [
            { token: conf.tokenCa, decimals: 18, price: marketData.tokenPriceUsd, stream: "amm" },
          ];
          if (projectKey === "mancer") {
            rewardLegs.push(
              { token: WETH, decimals: 18, price: marketData.ethPriceUsd || 0, stream: "dex" },
              { token: USDG, decimals: 6, price: 1, stream: "dex" },
            );
          }
          const cumulative = rewardLegs.map(() => []);
          const paidWindowStart = yieldWindowStartSec();
          for (let i = 0; i <= nDays; i++) {
            const fromBlock = blockTime.blockAt(paidWindowStart + i * oneDay);
            const t = await gg.activations(projectKey, { fromBlock });
            const totals = t.totals || [];
            rewardLegs.forEach((leg, legIdx) => {
              if (!(leg.price > 0)) {
                cumulative[legIdx].push(0);
                return;
              }
              const want = leg.token.toLowerCase();
              const paid = totals.filter(
                (x) => x.kind === "reward_paid" && (x.reward_token || "").toLowerCase() === want,
              );
              // Totals are base-unit strings; BigInt then scale, never a raw double.
              const sum = paid.reduce((acc, x) => acc + BigInt(x.total || "0"), 0n);
              cumulative[legIdx].push(Number(sum) / 10 ** leg.decimals);
            });
          }

          // cumulative[i] counts everything after dayBlocks[i], so day i is the
          // difference between consecutive reads.
          rewardLegs.forEach((leg, legIdx) => {
            if (!(leg.price > 0)) return;
            for (let i = 0; i < nDays; i++) {
              const amount = Math.max(0, cumulative[legIdx][i] - cumulative[legIdx][i + 1]);
              if (amount <= 0) continue;
              const usdVal = amount * leg.price;
              const ts = yieldSlotMidTs(i);
              if (leg.stream === "dex") {
                const before = revenueBreakdown.dexFeesUsd;
                creditSample(usdVal, ts, { dex: true });
                const booked = revenueBreakdown.dexFeesUsd - before;
                if (booked > 0) {
                  const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
                  if (dayIdx != null) {
                    revenueBreakdown.dailyDexReward[dayIdx] += booked;
                    revenueBreakdown.dexRewardUsd += booked;
                  }
                }
              } else {
                creditSample(usdVal, ts, { amm: true });
              }
            }
          });
        } catch (e) {
          // A 404 used to be skipped. A timeout or 500 took the same path
          // out of this function and the project catch republished the
          // previous snapshot, so Card Wall pulls stopped on the last day
          // the yield walk succeeded.
          const msg = String(e.message || e);
          // The index has not catalogued this vault yet. RewardPaid on the
          // staking contract is the same event the index would sum.
          if (/no project|404/i.test(msg) && conf.activationCa && conf.tokenCa) {
            try {
              const n = await creditRewardPaidLogs(conf, marketData, sevenDaysAgo, creditSample);
              console.warn(`[warn] ${projectKey}: RewardPaid from vault logs (${n}); index has no project yet`);
            } catch (e2) {
              console.warn(`[warn] ${projectKey}: RewardPaid skipped (${msg})`);
              if (projectKey !== "cardwall") truncatedWalks.push(`reward paid: ${msg}`);
            }
          } else {
            console.warn(`[warn] ${projectKey}: RewardPaid skipped (${msg})`);
            if (projectKey !== "cardwall") truncatedWalks.push(`reward paid: ${msg}`);
          }
        }
      } else {
        await fetchVaultTokenOutflows(conf, marketData, sevenDaysAgo, oneDay, {
          dailyUsdPerWeight,
          dailySampleUsd,
          revenueBreakdown,
          addSample: (usd) => { totalSampleUsd += usd; },
          totalNetworkWeight,
          truncated: truncatedWalks,
        });
      }

      if (projectKey === "mancer" && conf.streams?.dexCollector) {
          try {
            const fromBlock = blockTime.blockAt(sevenDaysAgo);
            const toBlock = await rpc.blockNumber();
            // Fee asset is WETH on ETH pairs and USDG on dollar pairs. A single
            // transfer above $50k is not a routing fee.
            const feeTokens = [
              { token: WETH, decimals: 18, price: marketData.ethPriceUsd || 0 },
              { token: USDG, decimals: 6, price: 1 },
            ];
            for (const fee of feeTokens) {
              if (!(fee.price > 0)) continue;
              const logs = await rpc.getLogs({
                address: fee.token,
                fromBlock,
                toBlock,
                topics: [TOPIC.transfer, null, addrTopic(conf.streams.dexCollector)],
              });
              for (const log of logs) {
                const amount = decodeUint(log.data, 0);
                if (amount == null || amount <= 0n) continue;
                const usd = (Number(amount) / 10 ** fee.decimals) * fee.price;
                if (!(usd > 0 && usd < 50_000)) continue;
                const ts = blockTime.at(parseInt(log.blockNumber, 16));
                if (ts < sevenDaysAgo) continue;
                creditSample(usd, ts, { dex: true });
              }
            }
          } catch (e) {
            truncatedWalks.push(`dex collector logs: ${e.message || e}`);
          }

          // Swap notional is the router's fill, not the fee that lands on the
          // collector. Kept off dailyDex so it does not enter protocol revenue
          // or the 25% Stonk partner share.
          if (conf.streams.swapRouter) {
            try {
              const fromBlock = blockTime.blockAt(sevenDaysAgo);
              const toBlock = await rpc.blockNumber();
              const logs = await rpc.getLogs({
                address: conf.streams.swapRouter,
                fromBlock,
                toBlock,
                topics: [MANCER_SWAP_TOPIC],
              });
              let n = 0;
              for (const log of logs) {
                const body = (log.data || "").slice(2);
                if (body.length < 64 * 5) continue;
                const amountIn = BigInt("0x" + body.slice(0, 64));
                const tokenIn = ("0x" + body.slice(64 * 2 + 24, 64 * 3)).toLowerCase();
                const fee = BigInt("0x" + body.slice(64 * 3, 64 * 4));
                const bps = Number(BigInt("0x" + body.slice(64 * 4, 64 * 5)));
                if (!(bps >= 0 && bps <= 100) || amountIn <= 0n) continue;
                const expected = (amountIn * BigInt(bps)) / 10000n;
                const diff = fee > expected ? fee - expected : expected - fee;
                if (expected > 0n && diff * 5n > expected) continue;
                const decimals = tokenIn === WETH ? 18 : tokenIn === USDG ? 6 : 0;
                const price = tokenIn === WETH ? (marketData.ethPriceUsd || 0) : tokenIn === USDG ? 1 : 0;
                if (!decimals || !(price > 0)) continue;
                const usd = (Number(amountIn) / 10 ** decimals) * price;
                if (!(usd > 0 && usd < 2_000_000)) continue;
                const ts = blockTime.at(parseInt(log.blockNumber, 16));
                if (ts < sevenDaysAgo) continue;
                const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
                if (dayIdx == null) continue;
                revenueBreakdown.dailyDexVolume[dayIdx] += usd;
                revenueBreakdown.dexVolumeUsd += usd;
                n++;
              }
              console.log(
                `  mancer router volume $${revenueBreakdown.dexVolumeUsd.toFixed(0)} ` +
                `across ${n} fills; dex fees $${(revenueBreakdown.dexFeesUsd || 0).toFixed(0)} ` +
                `(weth rewards $${(revenueBreakdown.dexRewardUsd || 0).toFixed(0)})`,
              );
            } catch (e) {
              console.warn(`[warn] mancer router swaps: ${e.message || e}`);
            }
          }
      }
  } else if (conf.yieldMode === "intern_clockin") {
      const clockInEngines = [...new Set([
        (conf.clockInCa || INTERN_ENGINE || "").toLowerCase(),
        (conf.clockInRetiredCa || INTERN_ENGINE_V3 || "").toLowerCase(),
      ].filter(Boolean))];
      const exchange = (conf.internExchangeCa || conf.ammCa || "").toLowerCase();
      if (!clockInEngines.length && !exchange) {
        console.log("  intern Clock In / Exchange CAs empty; yield left at zero");
      } else {
        const fromBlock = blockTime.blockAt(sevenDaysAgo);
        const toBlock = await rpc.blockNumber();
        const internPriceOf = (token) => {
          const t = (token || "").toLowerCase();
          if (!t || t === ZERO_ADDR) return marketData.ethPriceUsd || 0;
          if (t === WETH) return marketData.ethPriceUsd || 0;
          if (t === USDG) return 1;
          if (t === (conf.tokenCa || "").toLowerCase()) {
            return marketData.tokenPriceUsd || tokenPrices[t] || 0;
          }
          return tokenPrices[t] || 0;
        };

        // Intern CoC = inflows to Intern Clock In 4.0 and, inside the same
        // window, the retired 3.0 engine (ETH + ERC-20). A hop from one
        // engine to the other is not new yield. The 25% InternExchange
        // engine share already lands here, so it is not added a second time
        // from FeeRouted. Parent DependentDelivered is intern base pay and
        // is not this pot.
        if (clockInEngines.length) {
          const engineSet = new Set(clockInEngines);
          try {
            const tokens = [...new Set([WETH, USDG, ANT, ...Object.keys(TOKEN_TICKERS)].map((a) => a.toLowerCase()))]
              .filter((t) => internPriceOf(t) > 0);
            let n = 0;
            let usd = 0;
            for (const clockIn of clockInEngines) {
              const logs = await erc20Transfers(rpc, {
                tokens,
                to: clockIn,
                fromBlock,
                toBlock,
                label: "intern-clockin",
                blockTime,
              });
              for (const log of logs) {
                const price = internPriceOf(log.token);
                if (!(price > 0) || !(log.amount > 0)) continue;
                if (engineSet.has((log.from || "").toLowerCase())) continue;
                const usdVal = log.amount * price;
                creditSample(usdVal, log.timeStamp, { amm: true });
                n++;
                usd += usdVal;
              }
            }
            console.log(`  intern Clock In token inflows: ${n} transfers, $${usd.toFixed(2)}`);
          } catch (e) {
            truncatedWalks.push(`intern clockin logs: ${e.message || e}`);
          }

          for (const clockIn of clockInEngines) {
            try {
              await walkPagesBackTo(
                (page) => `${EXPLORER_API}?chain_id=${CHAIN_ID}&module=account&action=txlistinternal&address=${clockIn}&page=${page}&offset=1000&sort=desc${BLOCKSCOUT_KEY ? `&apikey=${BLOCKSCOUT_KEY}` : ""}`,
                sevenDaysAgo,
                (tx, ts) => {
                  const fromAddr = (tx.from || "").toLowerCase();
                  const toAddr = (tx.to || "").toLowerCase();
                  if (toAddr !== clockIn) return;
                  if (fromAddr === WETH || engineSet.has(fromAddr)) return;
                  const eth = Number(tx.value || 0) / 1e18;
                  if (!(eth > 0)) return;
                  creditSample(eth * (marketData.ethPriceUsd || 0), ts, { amm: true });
                },
              );
            } catch (e) {
              console.warn(`[warn] intern Clock In native ETH: ${e.message || e}`);
            }
          }
        }

        // Intern desks tile: gross InternExchange protocol fee (9.99%, split
        // 66% desk / 25% engine / 9% treasury). Engine share is intern CoC
        // via the Clock In walk above — do not creditSample it here.
        if (exchange) {
          try {
            const logs = await rpc.getLogs({
              address: exchange,
              fromBlock,
              toBlock,
              topics: [FEE_ROUTED_TOPIC],
            });
            let n = 0;
            let usd = 0;
            for (const log of logs) {
              const quote = topicAddr(log.topics[1]) || ZERO_ADDR;
              const toDesk = decodeUint(log.data, 0) ?? 0n;
              const toEngine = decodeUint(log.data, 1) ?? 0n;
              const toTreasury = decodeUint(log.data, 2) ?? 0n;
              const fee = toDesk + toEngine + toTreasury;
              if (fee <= 0n) continue;
              const ts = blockTime.at(parseInt(log.blockNumber, 16));
              if (ts < sevenDaysAgo) continue;
              const price = internPriceOf(quote);
              if (!(price > 0)) continue;
              const feeUsd = (Number(fee) / 1e18) * price;
              const dayIdx = yieldDayIdx(ts, sevenDaysAgo, oneDay);
              if (dayIdx == null || !(feeUsd > 0)) continue;
              revenueBreakdown.dexFeesUsd += feeUsd;
              revenueBreakdown.dailyDex[dayIdx] += feeUsd;
              n++;
              usd += feeUsd;
            }
            console.log(`  intern Exchange FeeRouted: ${n} fills, $${usd.toFixed(2)}`);
          } catch (e) {
            console.warn(`[warn] intern Exchange FeeRouted: ${e.message || e}`);
          }
        }
      }
  }

  // Refuse to publish a total derived from a window we could not see all of.
  // stonk's sample is scaled by totalNetworkWeight/oracleWeight (~600x), so a
  // short walk is not slightly low -- it is confidently wrong. Prefer the
  // on-disk daily cache (Actions restores cache/yield_days.json) over carrying
  // a whole previous snapshot.
  if (truncatedWalks.length) {
    const cached = cachedYieldSample(projectKey, sevenDaysAgo);
    if (cached) {
      console.warn(
        `[warn] ${projectKey}: ${truncatedWalks.join("; ")}; filling ${nDays}d from yield_days cache ` +
        `(window starts ${new Date(sevenDaysAgo * 1000).toISOString()}).`,
      );
      totalSampleUsd = 0;
      for (let i = 0; i < nDays; i++) {
        const usd = cached[i];
        dailyUsdPerWeight[i] = 0;
        totalSampleUsd += usd;
        dailySampleUsd[i] = usd;
        if (conf.yieldMode === "oracle_wallet" && conf.oracleWeight) {
          dailyUsdPerWeight[i] = usd / conf.oracleWeight;
          const scale = totalNetworkWeight / conf.oracleWeight;
          revenueBreakdown.dailyAmm[i] = usd * scale;
        } else {
          dailyUsdPerWeight[i] = usd / totalNetworkWeight;
          revenueBreakdown.dailyAmm[i] = usd;
        }
      }
      revenueBreakdown.ammFeesUsd = revenueBreakdown.dailyAmm.reduce((s, v) => s + v, 0);
    } else {
      console.warn(
        `[warn] ${projectKey}: yield truncated ${truncatedWalks.join("; ")} ` +
        `(window starts ${new Date(sevenDaysAgo * 1000).toISOString()}). Carrying prior yield.`,
      );
      return { unavailable: true, launchpadSnapshot: snapshotLaunchpad(revenueBreakdown) };
    }
  } else {
    persistYieldSample(projectKey, sevenDaysAgo, dailySampleUsd);
  }

  const yieldPerWeightUnitAnnual = conf.yieldMode === "oracle_wallet" 
      ? (totalSampleUsd / conf.oracleWeight) * (365 / YIELD_LOOKBACK_DAYS) * totalNetworkWeight
      : totalSampleUsd * (365 / YIELD_LOOKBACK_DAYS);

  return { 
      globalAnnualYield: yieldPerWeightUnitAnnual, 
      dailyDates, 
      dailyUsdPerWeight, 
      revenueBreakdown 
  };
}

function scanLockedStonkLiquidity(stonkCa, tokenPriceUsd) {
  const uniqueLps = new Map();
  let totalStonkLocked = 0;
  let totalLpUsd = 0;

  for (const pair of allDexPairs) {
      if (pair.chainId !== 'robinhood' && !(pair.url && pair.url.includes('robinhood'))) continue;
      const pairAddress = (pair.pairAddress || "").toLowerCase();
      if (!pairAddress || uniqueLps.has(pairAddress)) continue;

      const isBase = pair.baseToken?.address?.toLowerCase() === stonkCa;
      const isQuote = pair.quoteToken?.address?.toLowerCase() === stonkCa;

      if (isBase || isQuote) {
          const pairLiquidityUsd = pair.liquidity?.usd || 0;
          if (pairLiquidityUsd <= 0) continue;

          const stonkSideUsd = pairLiquidityUsd / 2;
          const stonkCount = tokenPriceUsd > 0 ? stonkSideUsd / tokenPriceUsd : 0;

          totalStonkLocked += stonkCount;
          totalLpUsd += pairLiquidityUsd;

          uniqueLps.set(pairAddress, {
              pairName: `${pair.baseToken?.symbol || '?'}/${pair.quoteToken?.symbol || '?'}`,
              dex: pair.dexId || "DEX",
              liquidityUsd: Math.round(pairLiquidityUsd),
              stonkAmount: Math.round(stonkCount)
          });
      }
  }

  return {
      totalStonkLocked: Math.round(totalStonkLocked),
      totalLpUsd: Math.round(totalLpUsd),
      pools: Array.from(uniqueLps.values()).sort((a, b) => b.liquidityUsd - a.liquidityUsd)
  };
}

async function loadTokenListPrices(tokenList) {
  const tokenResults = [];
  const validTokens = tokenList.filter(m => m.ca !== null);

  // Supply and burn balance for the whole list up front, in ONE request.
  //
  // This was the single largest metered cost after holder counts: two calls per
  // token, walked one at a time with a 200ms pause between each. The meme and
  // stock lists together are ~40 curated tokens plus the RHJ stock universe, so
  // walking them one-by-one used to be tens of credits per run.
  const supplyByToken = await gg.supplies(validTokens.map(m => m.ca)).catch((e) => {
    console.warn(`[warn] token supplies: ${e.message}; DexScreener prices still apply`);
    return new Map();
  });

  // DexScreener's /tokens/{a,b,c} endpoint silently drops pairs once the
  // address list gets long. One request for the whole meme table is why Yard,
  // Wall, and Coat showed $0 mcap next to priced project pages.
  const CHUNK = 5;
  let pairsMap = {};
  const validCas = validTokens.map((m) => m.ca);
  for (let i = 0; i < validCas.length; i += CHUNK) {
    const chunk = validCas.slice(i, i + CHUNK);
    try {
      const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${chunk.join(",")}`);
      const data = await res.json();
      if (data && data.pairs) {
          data.pairs.forEach(pair => {
              if (pair.chainId !== 'robinhood' && !(pair.url && pair.url.includes('robinhood'))) return;
              allDexPairs.push(pair);
              const b = pair.baseToken?.address?.toLowerCase();
              const q = pair.quoteToken?.address?.toLowerCase();
              
              [b, q].forEach(addr => {
                  if (!addr) return;
                  const existing = pairsMap[addr];
                  
                  const newTxs = (pair.txns?.h24?.buys || 0) + (pair.txns?.h24?.sells || 0);
                  const oldTxs = existing ? ((existing.txns?.h24?.buys || 0) + (existing.txns?.h24?.sells || 0)) : -1;
                  
                  if (newTxs > oldTxs) {
                      pairsMap[addr] = pair;
                  } else if (newTxs === oldTxs) {
                      const newVol = pair.volume?.h24 || 0;
                      const oldVol = existing ? (existing.volume?.h24 || 0) : -1;
                      if (newVol > oldVol) {
                          pairsMap[addr] = pair;
                      }
                  }
              });
          });
      }
    } catch (e) {
      console.warn(`[warn] dexscreener chunk: ${e.message}`);
    }
    if (i + CHUNK < validCas.length) await sleep(200);
  }

  for (const item of tokenList) {
      if (!item.ca) {
          tokenResults.push({
              name: item.name, ca: null, volume24h: 0, liquidity: 0,
              priceChange24h: 0, fdv: 0, marketCap: 0, burnt: 0, totalSupply: 1000000000, roi: "0.00%"
          });
          continue;
      }

      const pair = pairsMap[item.ca.toLowerCase()];
      let priceUsd = 0, volume24h = 0, liquidity = 0, priceChange24h = 0, fdv = 0, marketCap = 0;

      if (pair) {
          priceUsd = parseFloat(pair.priceUsd || 0);
          
          if (pair.quoteToken?.address?.toLowerCase() === item.ca.toLowerCase()) {
              const pNative = parseFloat(pair.priceNative || 1);
              if (pNative > 0) priceUsd = priceUsd / pNative;
              priceChange24h = pair.priceChange?.h24 !== undefined ? -(pair.priceChange.h24) : 0;
          } else {
              priceChange24h = pair.priceChange?.h24 || 0;
          }
          
          volume24h = pair.volume?.h24 || 0;
          liquidity = pair.liquidity?.usd || 0;
      }
      
      const ca = item.ca.toLowerCase();
      if (priceUsd > 0) tokenPrices[ca] = priceUsd;
      
      // Read from the batch fetched above rather than two calls per token.
      const s = supplyByToken.get(item.ca.toLowerCase());
      const scale = 10 ** (s?.decimals ?? 18);
      const burntBalance = s && s.dead !== null ? Number(s.dead) / scale : 0;
      const totalSupplyRaw = s && s.supply !== null ? Number(s.supply) / scale : 0;

      // Prefer a real supply read. If that failed, DexScreener's fdv/price is
      // a better basis than inventing 1e9 — that fake supply is what put a
      // billion-token cap on INDEX when the fold was still 409.
      let finalTotalSupply = totalSupplyRaw > 0 ? totalSupplyRaw : 0;
      if (!(finalTotalSupply > 0) && pair?.fdv > 0 && priceUsd > 0) {
        finalTotalSupply = Number(pair.fdv) / priceUsd;
      }
      
      fdv = priceUsd * finalTotalSupply;
      marketCap = priceUsd * Math.max(0, finalTotalSupply - burntBalance);

      tokenResults.push({
          name: item.name,
          ca: item.ca,
          volume24h,
          liquidity,
          priceChange24h,
          fdv,
          marketCap,
          burnt: Math.round(burntBalance),
          totalSupply: Math.round(finalTotalSupply),
          roi: "0.00%"
      });
  }
  return tokenResults;
}

function nsAddMaps(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = (Number(out[k]) || 0) + (Number(v) || 0);
  return out;
}

function nsSumTail(arrays) {
  const n = Math.max(0, ...arrays.map((a) => (Array.isArray(a) ? a.length : 0)));
  const out = Array(n).fill(0);
  for (const a of arrays) {
    if (!Array.isArray(a)) continue;
    const pad = n - a.length;
    for (let i = 0; i < a.length; i++) out[i + pad] += Number(a[i]) || 0;
  }
  return out;
}

function nsMeanTail(arrays) {
  const n = Math.max(0, ...arrays.map((a) => (Array.isArray(a) ? a.length : 0)));
  const out = Array(n).fill(0);
  const cnt = Array(n).fill(0);
  for (const a of arrays) {
    if (!Array.isArray(a)) continue;
    const pad = n - a.length;
    for (let i = 0; i < a.length; i++) {
      out[i + pad] += Number(a[i]) || 0;
      cnt[i + pad] += 1;
    }
  }
  return out.map((v, i) => (cnt[i] ? v / cnt[i] : 0));
}

function nsMergeDated(seriesList) {
  const map = new Map();
  for (const s of seriesList) {
    const labels = s?.labels || [];
    const data = s?.data || [];
    labels.forEach((d, i) => {
      const k = String(d).slice(0, 10);
      map.set(k, (map.get(k) || 0) + (Number(data[i]) || 0));
    });
  }
  const labels = [...map.keys()].sort();
  return { labels, data: labels.map((k) => map.get(k)) };
}

function nsMergeTierStats(list) {
  const windows = ["24h", "7d", "30d", "allTime"];
  const out = {};
  for (const p of list) {
    for (const [tier, stats] of Object.entries(p.activation?.tierStats || {})) {
      if (!out[tier]) out[tier] = {};
      for (const w of windows) {
        const s = stats[w] || {};
        out[tier][w] = {
          act: (out[tier][w]?.act || 0) + (Number(s.act) || 0),
          deact: (out[tier][w]?.deact || 0) + (Number(s.deact) || 0),
          up: (out[tier][w]?.up || 0) + (Number(s.up) || 0),
        };
      }
    }
  }
  return out;
}

function nsSumRevenue(list) {
  const first = list.find((p) => p.revenue) || {};
  const rev = { ...(first.revenue || {}) };
  const keys = [
    "ammFeesUsd", "securityBoxUsd", "launchpadUsd", "dexFeesUsd",
    "bondingFeesUsd", "bondingVolumeUsd", "launchCreateUsd",
  ];
  for (const k of keys) {
    rev[k] = list.reduce((s, p) => s + (Number(p.revenue?.[k]) || 0), 0);
  }
  for (const k of ["dailyAmm", "dailySecurityBox", "dailyLaunchpad", "dailyDex", "dailyBondingTax"]) {
    rev[k] = nsSumTail(list.map((p) => p.revenue?.[k]));
  }
  for (const k of ["historyAmm", "historyPaid", "historyFloat", "historyDex", "historyBox", "historyLaunchpad", "historyTotalUsd", "historyDates"]) {
    if (k === "historyDates") {
      const merged = nsMergeDated(list.map((p) => ({
        labels: p.revenue?.historyDates,
        data: p.revenue?.historyAmm,
      })));
      rev.historyDates = merged.labels;
      continue;
    }
    const merged = nsMergeDated(list.map((p) => ({
      labels: p.revenue?.historyDates,
      data: p.revenue?.[k],
    })));
    rev[k] = merged.data;
  }
  // Launch civ-pad tax stays on Stonk. Do not copy bonding/snipe onto Nightshades.
  rev.launchpadUsd = 0;
  rev.bondingFeesUsd = 0;
  rev.bondingVolumeUsd = 0;
  rev.launchCreateUsd = 0;
  rev.dailyLaunchpad = [];
  rev.dailyBondingTax = [];
  return rev;
}

function rollupNightshades(slices, markets, prev) {
  const keys = Object.keys(NIGHTSHADES_FACTIONS).filter((k) => slices[k]);
  const list = keys.map((k) => slices[k]);
  if (!list.length) return prev || null;

  const maxSupply = 12000;
  const activeCount = list.reduce((s, p) => s + (Number(p.activation?.activeCount) || 0), 0);
  const breakdown = list.reduce((acc, p) => nsAddMaps(acc, p.activation?.breakdown), {});
  const dualBurn = {
    totalBurnTokens: list.reduce((s, p) => s + (Number(p.activation?.dualBurn?.totalBurnTokens) || 0), 0),
    equivalentBrokersBurnt: list.reduce((s, p) => s + (Number(p.activation?.dualBurn?.equivalentBrokersBurnt) || 0), 0),
  };
  const cum = nsMergeDated(list.map((p) => ({
    labels: p.activation?.history?.labels,
    data: p.activation?.history?.cumulative,
  })));
  const dAct = nsMergeDated(list.map((p) => ({
    labels: p.activation?.history?.labels,
    data: p.activation?.history?.dailyActivations,
  })));
  const dDeact = nsMergeDated(list.map((p) => ({
    labels: p.activation?.history?.labels,
    data: p.activation?.history?.dailyDeactivations,
  })));

  const ownership = {
    ammVaultNfts: list.reduce((s, p) => s + (Number(p.ownership?.ammVaultNfts) || 0), 0),
    burntNfts: list.reduce((s, p) => s + (Number(p.ownership?.burntNfts) || 0), 0),
    currentMaxSupply: maxSupply,
    circulatingNftSupply: 0,
    nftHolders: list.reduce((s, p) => s + (Number(p.ownership?.nftHolders) || 0), 0),
    stonkHolders: list.reduce((s, p) => s + (Number(p.ownership?.stonkHolders || p.ownership?.tokenHolders) || 0), 0),
    ownershipRatio: 0,
    historicalGrowth: nsMergeDated(list.map((p) => p.ownership?.historicalGrowth || {})),
    burnHistory: (() => {
      const merged = nsMergeDated(list.map((p) => p.ownership?.burnHistory || {}));
      return merged.labels.length ? { ...merged, source: "rollup" } : null;
    })(),
  };
  ownership.circulatingNftSupply = Math.max(0, maxSupply - ownership.ammVaultNfts);
  ownership.ownershipRatio = ownership.circulatingNftSupply > 0
    ? +Math.min(100, (ownership.nftHolders / ownership.circulatingNftSupply) * 100).toFixed(2)
    : 0;
  ownership.tokenHolders = ownership.stonkHolders;
  ownership.permanentlyBurntTokens = dualBurn.totalBurnTokens;
  ownership.permanentlyBurntUnits = dualBurn.equivalentBrokersBurnt;

  const template = list.find((p) => Array.isArray(p.tiers) && p.tiers.length)?.tiers || [];
  const mappedTiers = template.map((t) => {
    const peers = list.map((p) => {
      const x = (p.tiers || []).find((row) => row.tier === t.tier);
      if (!x) return null;
      const y = Number(x.trackedAnnualYieldUsd) || 0;
      const active = Number(p.activation?.activeCount) || 0;
      return { x, y, w: active > 0 ? active : 1 };
    }).filter(Boolean);
    const wSum = peers.reduce((s, p) => s + p.w, 0) || 1;
    const yieldMean = peers.reduce((s, p) => s + p.y * p.w, 0) / wSum;
    return {
      ...t,
      trackedAnnualYieldUsd: yieldMean,
      dailyDates: peers.find((p) => p.x.dailyDates?.length)?.x.dailyDates || t.dailyDates || [],
      dailyYields: nsMeanTail(peers.map((p) => p.x.dailyYields)),
    };
  });

  const snapByDate = new Map();
  for (const p of list) {
    for (const snap of p.dailySnapshots || []) {
      if (!snap?.date) continue;
      const k = String(snap.date).slice(0, 10);
      const cur = snapByDate.get(k) || {
        date: k,
        timestamp: snap.timestamp || 0,
        tokenPriceUsd: 0,
        nftFloorEth: 0,
        nftFloorUsd: 0,
        totalBurn: 0,
        tokenHolders: 0,
        nftHolders: 0,
        ownershipRatio: 0,
        activeCount: 0,
        percentActivated: 0,
        tierActive: {},
        _pxN: 0,
        _flN: 0,
      };
      cur.timestamp = Math.max(cur.timestamp || 0, snap.timestamp || 0);
      if (snap.tokenPriceUsd > 0) {
        cur.tokenPriceUsd += snap.tokenPriceUsd;
        cur._pxN += 1;
      }
      if (snap.nftFloorEth > 0) {
        cur.nftFloorEth += snap.nftFloorEth;
        cur._flN += 1;
      }
      cur.nftFloorUsd += Number(snap.nftFloorUsd) || 0;
      cur.totalBurn += Number(snap.totalBurn) || 0;
      cur.tokenHolders += Number(snap.tokenHolders) || 0;
      cur.nftHolders += Number(snap.nftHolders) || 0;
      cur.activeCount += Number(snap.activeCount) || 0;
      cur.tierActive = nsAddMaps(cur.tierActive, snap.tierActive);
      snapByDate.set(k, cur);
    }
  }
  const dailySnapshots = [...snapByDate.values()].sort((a, b) => a.date.localeCompare(b.date)).map((s) => {
    const { _pxN, _flN, ...row } = s;
    if (_pxN) row.tokenPriceUsd = row.tokenPriceUsd / _pxN;
    if (_flN) row.nftFloorEth = +(row.nftFloorEth / _flN).toFixed(3);
    row.percentActivated = maxSupply > 0 ? +((row.activeCount / maxSupply) * 100).toFixed(2) : 0;
    row.ownershipRatio = row.nftHolders && ownership.circulatingNftSupply
      ? +Math.min(100, (row.nftHolders / ownership.circulatingNftSupply) * 100).toFixed(2)
      : 0;
    return row;
  });

  return {
    market: markets.nightshades || list[0].market,
    activation: {
      activeCount,
      percentActivated: maxSupply > 0 ? +((activeCount / maxSupply) * 100).toFixed(2) : 0,
      breakdown,
      dualBurn,
      activeHolders: list.reduce((s, p) => s + (Number(p.activation?.activeHolders) || 0), 0),
      tierStats: nsMergeTierStats(list),
      history: {
        labels: cum.labels,
        cumulative: cum.data,
        dailyActivations: dAct.data,
        dailyDeactivations: dDeact.data,
      },
    },
    ownership,
    tiers: mappedTiers,
    revenue: nsSumRevenue(list),
    lockedLp: null,
    underConstruction: false,
    dailySnapshots,
    config: {
      ticker: "NIGHT",
      kind: "factions",
      factions: Object.keys(NIGHTSHADES_FACTIONS),
      unitValue: 1_000_000,
      logo: "Knight.png",
      maxSupply,
    },
    factions: Object.fromEntries(keys.map((k) => [k, {
      ...slices[k],
      config: {
        ...(slices[k].config || {}),
        ticker: NIGHTSHADES_FACTIONS[k].ticker,
        faction: k,
        unitValue: NIGHTSHADES_FACTIONS[k].unitValue,
        nftCa: NIGHTSHADES_FACTIONS[k].nftCa,
        tokenCa: NIGHTSHADES_FACTIONS[k].tokenCa,
      },
    }])),
  };
}

function applyMancerShareToStonk(stonk, mancer) {
  const rev = stonk?.revenue;
  if (!rev) return;
  const dayLabels = rev.dailyDates || [];
  if (!dayLabels.length) return;
  if (!Array.isArray(rev.dailyBooster) || rev.dailyBooster.length !== dayLabels.length) {
    rev.dailyBooster = dayLabels.map((_, i) => Number(rev.dailyBooster?.[i]) || 0);
  }
  const mDates = mancer?.revenue?.dailyDates || [];
  const mDex = mancer?.revenue?.dailyDex || [];
  const mIdx = new Map(mDates.map((d, i) => [dates.dateKey(d), i]));
  dayLabels.forEach((d, i) => {
    const j = mIdx.get(dates.dateKey(d));
    if (j == null) return;
    // Partner share is the dex tax, not holder rewards paid in WETH/USDG and
    // not the router's swap notional.
    const tax = Math.max(0, (Number(mDex[j]) || 0) - (Number(mancer?.revenue?.dailyDexReward?.[j]) || 0));
    rev.dailyBooster[i] = (Number(rev.dailyBooster[i]) || 0) + tax * MANCER_STONK_SHARE;
  });
  rev.boosterUsd = rev.dailyBooster.reduce((s, v) => s + (Number(v) || 0), 0);
}

async function run() {
  console.log("Starting Multi-Project Build...");
  const runStarted = Date.now();
  fetchDeadline = runStarted + 30 * 60 * 1000;
  let previousData = {};
  previousData = readPreviousData();

  // Extend the block-time anchor table before anything reads a log, because
  // `blockTime.at()` interpolates between anchors and CLAMPS outside them —
  // past the last anchor every block reports that anchor's timestamp. Events
  // from the current hour would all share one stale time and land in the wrong
  // 24h bucket. On a warm cache the chain has only moved ~36k blocks since the
  // last run, so this adds an anchor or two.
  const earliestGenesis = Math.min(
    ...Object.values(PROJECTS).filter((p) => !isSpecial(p) && p.kind !== "factions" && Number(p.genesisBlock) > 0).map((p) => p.genesisBlock),
    ...Object.values(NIGHTSHADES_FACTIONS).map((p) => p.genesisBlock),
  );
  let chainHead;
  try {
    chainHead = await withRetries(() => rpc.blockNumber(), 4, "eth_blockNumber");
    await blockTime.ensureRange(rpc, earliestGenesis, chainHead, (done, total) => {
      process.stdout.write(`\r  block-time anchors: ${done}/${total}   `);
    });
  } catch (e) {
    if (!blockTime.anchors.length) throw e;
    chainHead = blockTime.anchors[blockTime.anchors.length - 1][0];
    console.warn(`[warn] block-time refresh failed (${e.message}); using cached anchors to block ${chainHead}`);
  }
  console.log(`\r  block-time anchors: ${blockTime.anchors.length} covering to block ${chainHead}`.padEnd(70));

  // Card Wall's gacha read happens after the other books, which is past the
  // 30 minute deadline. A scan that starts that late throws before the new
  // till is touched, and the hour republishes the old pulls. Warm the log
  // cache now, while the clock still has room.
  try {
    await warmGachaLogs({ rpc, blockTime, deadline: runStarted + 16 * 60 * 1000 });
  } catch (e) {
    console.warn(`[warn] gacha log warm: ${e.message}`);
  }

  // The index has to be reachable and current before we overwrite data.json.
  // Checking here means an outage fails the run in the first second with a
  // clear message, rather than part-way through after several projects have
  // already been rebuilt.
  const idx = await withRetries(() => gg.status(), 4, "gg-index status");
  console.log(`  gg-index: head ${idx.chain_head}, ${idx.cursors.length} cursors`);

  const markets = await loadMarketPrices();
  let memeData = previousData.memes || [];
  let stockData = previousData.stocks || [];
  try {
    memeData = await loadTokenListPrices(MEMES);
  } catch (e) {
    console.warn(`[warn] memes: ${e.message}; carrying previous`);
  }
  try {
    stockData = await loadTokenListPrices(await loadStockUniverse());
  } catch (e) {
    console.warn(`[warn] stocks: ${e.message}; carrying previous`);
  }
  const sevenDaysAgo = Math.floor(Date.now() / 1000) - YIELD_LOOKBACK_DAYS * 86400;
  
  const finalJson = { 
    lastUpdated: new Date().toISOString(), 
    projects: {}, 
    memes: memeData, 
    stocks: stockData 
  };

  let projectsOk = 0;
  let projectsFailed = 0;
  let stonkFetched = false;

  const loopEntries = [
    ...Object.entries(PROJECTS).filter(([, conf]) => conf.kind !== "factions"),
    ...Object.entries(NIGHTSHADES_FACTIONS),
  ];

  function preferPublishedGacha(next, prev) {
    if (!next) return prev || null;
    const { partial, ...published } = next;
    if (!prev) return published;
    if (partial && (published.pulls || 0) < (prev.pulls || 0)) {
      console.warn(`  gacha scan paused at ${published.pulls} pulls; keeping the published ${prev.pulls}`);
      return prev;
    }
    const prevAwarded = prev.edge?.awarded || 0;
    const nextAwarded = published.edge?.awarded || 0;
    if (nextAwarded + 25 >= prevAwarded) return published;
    const valueByDay = new Map((prev.historyDates || []).map((d, i) => [d, prev.historyValue?.[i] || 0]));
    const prevMachines = new Map((prev.machines || []).map((m) => [m.id, m]));
    console.warn(
      `  gacha cards still catching up (${nextAwarded} awarded vs ${prevAwarded}); keeping the published drop strip`,
    );
    return {
      ...published,
      drops: prev.drops,
      edge: prev.edge,
      historyValue: (published.historyDates || []).map((d, i) => {
        const mined = published.historyValue?.[i] || 0;
        return mined > 0 ? mined : (valueByDay.get(d) || 0);
      }),
      machines: (published.machines || []).map((m) => {
        const old = prevMachines.get(m.id);
        if (!old || m.valueOut > 0 || !(old.valueOut > 0)) return m;
        const paidIn = Number(m.paidIn) || 0;
        return { ...m, valueOut: old.valueOut, spread: Math.round((paidIn - old.valueOut) * 100) / 100 };
      }),
    };
  }

  async function loadCardwallGacha(prev) {
    const wallByDay = {};
    for (const s of prev?.dailySnapshots || []) {
      const k = dates.dateKey(s?.date);
      if (k && Number(s.tokenPriceUsd) > 0) wallByDay[k] = Number(s.tokenPriceUsd);
    }
    const live = markets.cardwall || {};
    return fetchGachaRevenue({
      rpc,
      blockTime,
      wallByDay,
      wallSpot: live.tokenPriceUsd || 0,
      ethSpot: live.ethPriceUsd || 0,
      deadline: fetchDeadline,
    });
  }

  for (const [projectKey, conf] of loopEntries) {
      console.log(`\n--- Processing ${projectKey.toUpperCase()} ---`);
      const isNsFaction = !!NIGHTSHADES_FACTIONS[projectKey];
      const prevProjData = isNsFaction
        ? (previousData.projects?.nightshades?.factions?.[projectKey] || previousData.projects?.[projectKey] || {})
        : (previousData.projects ? previousData.projects[projectKey] : {});
      const fetchOnly = (process.env.FETCH_ONLY || "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (fetchOnly.length && !fetchOnly.includes(projectKey) && !(fetchOnly.includes("nightshades") && isNsFaction)) {
        if (prevProjData && Object.keys(prevProjData).length) {
          finalJson.projects[projectKey] = {
            ...prevProjData,
            market: { ...(prevProjData.market || {}), ...(markets[projectKey] || {}) },
          };
          console.log(`  skipped (FETCH_ONLY=${fetchOnly.join(",")}); prices refreshed`);
        }
        continue;
      }

      if (projectKey === "interns" && !internContractsReady(conf)) {
        finalJson.projects.interns = buildInternStub(conf, markets, prevProjData);
        console.log("  intern CAs empty; mint-desk stub (fill nftCa + activationCa to go live)");
        projectsOk++;
        continue;
      }

      if (projectKey === "moods" && !moodsContractsReady(conf)) {
        finalJson.projects.moods = buildMoodsStub(conf, markets, prevProjData);
        console.log("  moods Anvil CAs empty; claim stub (fill tokenCa + ammCa + activationCa for Nov 6)");
        projectsOk++;
        continue;
      }

      if (conf.kind === "mutual") {
        try {
          const spot = markets[projectKey] || {};
          const built = await fetchMutualFun({
            rpc,
            blockTime,
            ethPriceUsd: spot.ethPriceUsd || ethPriceUsd,
            tokenPriceUsd: spot.tokenPriceUsd || 0,
            tokenPrices,
            genesisBlock: conf.genesisBlock,
          });
          await attachMutualOwnership(conf, built, prevProjData);
          if (conf.ammCa && conf.nftCa) {
            try {
              const head = await rpc.blockNumber();
              const pinned = blockTime.anchors?.length ? blockTime.anchors[blockTime.anchors.length - 1][0] : head;
              await blockTime.ensureRange(rpc, Math.min(pinned, head), head);
              const fromTs = Math.floor(Date.now() / 1000) - 2 * 86400;
              const fresh = await walkAmmFlow({
                rpc,
                blockTime,
                nft: conf.nftCa,
                amm: conf.ammCa,
                fromBlock: blockTime.blockAt(fromTs),
                toBlock: head,
              });
              built.ammFlow = mergeAmmFlow(prevProjData.ammFlow, fresh);
            } catch (e) {
              console.warn(`[warn] mutual fun amm flow: ${e.message}`);
              if (prevProjData.ammFlow) built.ammFlow = prevProjData.ammFlow;
            }
          }
          finalJson.projects[projectKey] = built;
          projectsOk++;
        } catch (e) {
          console.warn(`[warn] mutual fun: ${e.message || e}`);
          if (prevProjData && Object.keys(prevProjData).length) {
            finalJson.projects[projectKey] = prevProjData;
          }
          projectsFailed++;
        }
        continue;
      }

      try {
      if (isSpecial(conf)) {
        console.log(`  special (${conf.kind})`);
        finalJson.projects[projectKey] = await buildSpecialProject({
          key: projectKey,
          conf,
          market: markets[projectKey],
          prev: prevProjData,
          gg,
          dexPairs: allDexPairs,
        });
        projectsOk++;
        continue;
      }

      let activationStats;
      try {
        activationStats = projectKey === "cardwall"
          ? await fetchCardWallLiveActivations(conf, prevProjData.activation || {})
          : await fetchActivations(projectKey, conf);
      } catch (e) {
        if (!prevProjData.activation || !Object.keys(prevProjData.activation).length) throw e;
        console.warn(`[warn] ${projectKey}: activations: ${e.message}; using previous`);
        activationStats = prevProjData.activation;
      }
      const ownershipStats = await getOwnershipStats(conf, activationStats.dualBurn?.equivalentBrokersBurnt, prevProjData);
      if (projectKey === "interns") await attachInternOwnership(conf, ownershipStats);
      ownershipStats.burnHistory = await fetchBurnHistory(projectKey, prevProjData?.ownership?.burnHistory);
      let moodsCollector = prevProjData?.collector || null;
      if (projectKey === "moods") {
        try {
          moodsCollector = await fetchMoodCollector({ supply: conf.maxSupply || 3333 });
          console.log(`  moods collector: ${moodsCollector.frozen} frozen, ${moodsCollector.stone} stone`);
        } catch (e) {
          console.warn(`[warn] moods collector: ${e.message}`);
        }
      }

      let ledger = null;
      if (conf.vaultLedger) {
        try {
          ledger = await fetchVaultLedger(conf.vaultLedger, sevenDaysAgo);
        } catch (e) {
          console.warn(`[warn] ${projectKey}: vault ledger: ${e.message}`);
        }
      }
      if (ledger) {
        console.log(`  vault ledger: ${ledger.count} slabs, $${ledger.deliveredUsd} delivered, $${ledger.vaultedUsd} in vault`);
      }

      let yieldData;
      try {
        yieldData = await getGlobalYield(projectKey, conf, sevenDaysAgo, activationStats, markets[projectKey]);
      } catch (e) {
        console.warn(`[warn] ${projectKey}: yield: ${e.message}`);
        yieldData = { unavailable: true, launchpadSnapshot: null };
      }
      // Card Wall ROI is the slab ledger, not RewardPaid. A failed yield walk
      // must not throw away that ledger or skip the pull scan.
      if (projectKey === "cardwall" && yieldData?.unavailable && ledger) {
        const rainDates = ledger.historyDates?.length ? ledger.historyDates : (ledger.dailyDates || []);
        yieldData = {
          globalAnnualYield: 0,
          dailyDates: rainDates,
          dailyUsdPerWeight: Array(Math.max(rainDates.length, 1)).fill(0),
          revenueBreakdown: { ...(prevProjData.revenue || {}), dailyDates: rainDates },
        };
      }
      const yieldCarried = !!(yieldData && yieldData.unavailable);

      let totalNetworkWeight = 0;
      for (const t of conf.tiers) totalNetworkWeight += ((activationStats.breakdown[t.id] || 0) * t.weight);

      let mappedTiers;
      let revenueBreakdown;
      let dailySnapshots = prevProjData.dailySnapshots || [];

      if (yieldCarried && Array.isArray(prevProjData.tiers) && prevProjData.tiers.length) {
        console.warn(`[warn] ${projectKey}: using previous yield/revenue (window incomplete).`);
        mappedTiers = slideTierWindow(prevProjData.tiers);
        revenueBreakdown = { ...(prevProjData.revenue || {}) };
        applyLaunchpadSnapshot(
          revenueBreakdown,
          projectKey === "stonk" && yieldData.launchpadSnapshot
            ? yieldData.launchpadSnapshot
            : snapshotLaunchpad(revenueBreakdown),
        );
      } else {
        if (yieldCarried) {
          throw new Error(`${projectKey}: yield unavailable and no previous snapshot to carry forward.`);
        }
        let yieldPerWeightUnitAnnual = totalNetworkWeight > 0 ? (yieldData.globalAnnualYield / totalNetworkWeight) : 0;

        // Card Wall ROI is VaultLedger rain, not the 7-day RewardPaid sample.
        // Slabs arrive in bursts; a quiet week printed ~$6/yr against ~$22k
        // already delivered. Trailing 30d once the vault is a month old.
        let staking = null;
        if (projectKey === "cardwall") {
          try {
            staking = await fetchCardWallStaking(conf, markets[projectKey].tokenPriceUsd || 0);
            console.log(
              `  staking to holders: $${staking.usd30.toFixed(0)} / 30d, $${staking.usdLife.toFixed(0)} life (${staking.payments} payments)`,
            );
          } catch (e) {
            console.warn(`[warn] cardwall staking: ${e.message}`);
          }
          if (staking && !staking.caughtUp) {
            const prev30 = Number(prevProjData.revenue?.holderStaking30dUsd) || 0;
            const prevLife = Number(prevProjData.revenue?.holderStakingLifeUsd) || 0;
            console.warn(
              `[warn] cardwall staking: log backfill through block ${staking.cursor}; keeping previous $${prev30.toFixed(0)}/30d`,
            );
            staking = {
              usd30: prev30 || staking.usd30,
              usdLife: prevLife || staking.usdLife,
              payments: staking.payments,
              byDay: new Map(),
              carried: true,
            };
          } else if (!staking) {
            const prev30 = Number(prevProjData.revenue?.holderStaking30dUsd) || 0;
            const prevLife = Number(prevProjData.revenue?.holderStakingLifeUsd) || 0;
            if (prev30 > 0 || prevLife > 0) {
              staking = { usd30: prev30, usdLife: prevLife, payments: 0, byDay: new Map(), carried: true };
              console.warn(`[warn] cardwall staking: using previous $${prev30.toFixed(0)}/30d`);
            }
          }
        }

        let rainYieldByTier = null;
        if (ledger && ledger.deliveredUsd > 0) {
          const rain = rainAnnualFromLedger(ledger);
          const annualDelivered = rain.annual;
          let rainNetwork = 0;
          for (const t of conf.tiers) {
            rainNetwork += (activationStats.breakdown[t.id] || 0) * (t.rainWeight || 0);
          }
          if (rainNetwork <= 0) rainNetwork = conf.tiers.reduce((s, t) => s + (t.rainWeight || 0), 0) || 1;
          const perPoint = annualDelivered / rainNetwork;
          rainYieldByTier = {};
          for (const t of conf.tiers) rainYieldByTier[t.id] = (t.rainWeight || 0) * perPoint;
          yieldData.revenueBreakdown.holderRainUsd = ledger.deliveredUsd;
          yieldData.revenueBreakdown.holderRainAnnualUsd = +annualDelivered.toFixed(2);
          yieldData.revenueBreakdown.holderRainWindow = rain.window;
          yieldData.revenueBreakdown.ammFeesUsd = ledger.deliveredUsd;
          yieldData.revenueBreakdown.dailyAmm = ledger.historyDelivered?.length ? ledger.historyDelivered : (ledger.dailyDelivered || yieldData.revenueBreakdown.dailyAmm);
          yieldData.revenueBreakdown.dailyDex = ledger.historyVaulted?.length ? ledger.historyVaulted : (ledger.dailyVaulted || yieldData.revenueBreakdown.dailyDex);
          console.log(`  rain yield (rarity): $${annualDelivered.toFixed(0)}/yr over ${rain.days.toFixed(1)}d (${rain.window}), ${rainNetwork} rain-weight`);
        }

        let rainNetworkForDaily = 0;
        for (const t of conf.tiers) {
          rainNetworkForDaily += (activationStats.breakdown[t.id] || 0) * (t.rainWeight || t.weight / 100 || 0);
        }
        if (rainNetworkForDaily <= 0) rainNetworkForDaily = conf.tiers.reduce((s, t) => s + (t.rainWeight || 1), 0) || 1;

        const histDates = ledger?.historyDates?.length ? ledger.historyDates : (ledger?.dailyDates || yieldData.dailyDates);
        const histDelivered = ledger?.historyDelivered?.length ? ledger.historyDelivered : (ledger?.dailyDelivered || []);

        let stakeWeight = 0;
        if (staking && staking.usd30 > 0) {
          for (const t of conf.tiers) stakeWeight += (activationStats.breakdown[t.id] || 0) * t.weight;
          yieldData.revenueBreakdown.holderStaking30dUsd = staking.usd30;
          yieldData.revenueBreakdown.holderStakingLifeUsd = staking.usdLife;
        }
        const stakeAnnualPool = staking && staking.usd30 > 0 ? staking.usd30 * (365 / 30) : 0;

        const starFloors = markets[projectKey].starFloorEth || [];
        const listedStars = starFloors.map(Number).filter((n) => n > 0);
        mappedTiers = [];
        for (const t of conf.tiers) {
          const rainAnnual = rainYieldByTier
            ? (rainYieldByTier[t.id] || 0)
            : t.weight * yieldPerWeightUnitAnnual;
          const stakeAnnual = stakeWeight > 0 ? stakeAnnualPool * (t.weight / stakeWeight) : 0;
          const annual = rainAnnual + stakeAnnual;
          const floorEth = (listedStars.length ? Math.min(...listedStars) : markets[projectKey].nftFloorEth) || 0;
          const share = (t.rainWeight || 0) / rainNetworkForDaily;
          mappedTiers.push({
            tier: t.id,
            name: t.name,
            reqTokens: t.reqTokens,
            multiplier: `${(t.weight/100).toFixed(2)}x`,
            weight: t.weight,
            rainWeight: t.rainWeight || null,
            floorEth,
            trackedAnnualYieldUsd: annual,
            dailyDates: histDates,
            dailyYields: histDelivered.length
              ? histDelivered.map((usd) => usd * share)
              : yieldData.dailyUsdPerWeight.map((val) => val * t.weight)
          });
        }
        revenueBreakdown = yieldData.revenueBreakdown;

        const snapshotRow = (date, timestamp, annualByTier, priceUsd) => {
            const px = priceUsd > 0 && priceUsd !== 0.03 ? priceUsd : markets[projectKey].tokenPriceUsd;
            const floorEth = markets[projectKey].nftFloorEth || 0;
            const ethUsd = markets[projectKey].ethPriceUsd || 0;
            const floorSource = markets[projectKey].floorSource || null;
            return {
            date,
            timestamp,
            tokenPriceUsd: px,
            nftFloorEth: floorEth,
            nftFloorUsd: floorEth * ethUsd,
            ...(floorSource ? { floorSource } : {}),
            ...(projectKey === "cardwall" && listedStars.length ? { starFloorEth: starFloors.map((v) => (Number(v) > 0 ? Number(v) : null)) } : {}),
            totalBurn: (activationStats.dualBurn || {}).totalBurnTokens || 0,
            tokenHolders: conf.yieldMode === "intern_clockin" || (ownershipStats.stonkHolders == null && ownershipStats.tokenHolders == null)
              ? null
              : (ownershipStats.stonkHolders || ownershipStats.tokenHolders || 0),
            nftHolders: ownershipStats.nftHolders == null ? null : ownershipStats.nftHolders,
            ammVaultNfts: ownershipStats.ammVaultNfts || 0,
            ownershipRatio: ownershipStats.ownershipRatio == null ? null : ownershipStats.ownershipRatio,
            activeCount: activationStats.activeCount || 0,
            percentActivated: activationStats.percentActivated || 0,
            tierActive: { ...(activationStats.breakdown || {}) },
            tiers: mappedTiers.map(t => {
                const floorUsd = (t.floorEth || markets[projectKey].nftFloorEth) * markets[projectKey].ethPriceUsd;
                const actCost = t.reqTokens * px;
                const totalCost = floorUsd + actCost;
                const annual = annualByTier ? annualByTier[t.tier] : t.trackedAnnualYieldUsd;
                const roi = totalCost > 0 ? (annual / totalCost) * 100 : 0;
                return { tier: t.tier, roi: roi, yieldUsd: annual };
            })
        };
        };

        const todayStr = dates.utcIso();
        if (projectKey === "cardwall" && histDates.length && histDelivered.length && staking && !staking.carried) {
          const prevPxByDate = {};
          const prevByDate = {};
          for (const s of prevProjData.dailySnapshots || []) {
            if (!s?.date) continue;
            prevByDate[dates.dateKey(s.date)] = s;
            if (s.tokenPriceUsd > 0 && s.tokenPriceUsd !== 0.03) prevPxByDate[s.date] = s.tokenPriceUsd;
          }
          let lastPx = markets[projectKey].tokenPriceUsd;
          let cum = 0;
          let cumStake = 0;
          const start = ledger.firstDeliveredAt || ledger.firstRecordedAt || Math.floor(Date.now() / 1000);
          dailySnapshots = histDates.map((date, i) => {
            cum += histDelivered[i] || 0;
            cumStake += staking?.byDay?.get(date) || 0;
            const dayTs = (ledger.historyTs && ledger.historyTs[i]) || (start + i * 86400);
            const elapsed = Math.max(1, (dayTs - start) / 86400);
            const annualNet = cum * (365 / elapsed);
            const stakeAnnualNow = cumStake * (365 / elapsed);
            const annualByTier = {};
            for (const t of mappedTiers) {
              const rainPart = annualNet * ((t.rainWeight || 0) / rainNetworkForDaily);
              const stakePart = stakeWeight > 0 ? stakeAnnualNow * (t.weight / stakeWeight) : 0;
              annualByTier[t.tier] = rainPart + stakePart;
            }
            if (prevPxByDate[date] > 0) lastPx = prevPxByDate[date];
            const row = snapshotRow(date, dayTs * 1000, annualByTier, lastPx);
            const prev = prevByDate[dates.dateKey(date)];
            if (prev && Number(prev.totalBurn) > 0 && dates.dateKey(date) !== todayStr) {
              row.totalBurn = prev.totalBurn;
            }
            return row;
          });
        } else {
          const currentSnapshot = snapshotRow(todayStr, Date.now());
          if (dailySnapshots.length > 0 && dailySnapshots[dailySnapshots.length - 1].date === todayStr) {
              dailySnapshots[dailySnapshots.length - 1] = currentSnapshot;
          } else {
              dailySnapshots.push(currentSnapshot);
          }
          if (dailySnapshots.length > 365) dailySnapshots.shift();
        }
      }

      {
        const todayStr = dates.utcIso();
        const liveBurnTok = (activationStats.dualBurn || {}).totalBurnTokens || 0;
        const lastSnap = dailySnapshots[dailySnapshots.length - 1];
        if (!lastSnap || dates.dateKey(lastSnap.date) !== todayStr) {
          dailySnapshots = [...dailySnapshots, {
            ...(lastSnap || {}),
            date: todayStr,
            timestamp: Date.now(),
            totalBurn: liveBurnTok || lastSnap?.totalBurn || 0,
            tokenPriceUsd: markets[projectKey].tokenPriceUsd || lastSnap?.tokenPriceUsd || 0,
            tokenHolders: conf.yieldMode === "intern_clockin" || (ownershipStats.stonkHolders == null && ownershipStats.tokenHolders == null)
              ? (lastSnap?.tokenHolders ?? null)
              : (ownershipStats.stonkHolders || ownershipStats.tokenHolders || lastSnap?.tokenHolders || 0),
            nftHolders: ownershipStats.nftHolders == null ? (lastSnap?.nftHolders ?? null) : ownershipStats.nftHolders,
            activeCount: activationStats.activeCount || lastSnap?.activeCount || 0,
            percentActivated: activationStats.percentActivated || lastSnap?.percentActivated || 0,
            tierActive: { ...(activationStats.breakdown || lastSnap?.tierActive || {}) },
          }];
          if (dailySnapshots.length > 365) dailySnapshots.shift();
        } else if (liveBurnTok > 0) {
          lastSnap.totalBurn = liveBurnTok;
        }
      }

      if (projectKey === "stonk" && revenueBreakdown) {
        try {
          const book = await fetchPairTokens({
            rpc,
            blockTime,
            ethPriceUsd: markets[projectKey]?.ethPriceUsd,
            tokenPrices,
            lookbackDays: YIELD_LOOKBACK_DAYS,
          });
          carryPairTokens(revenueBreakdown, prevProjData.revenue, book);
          console.log(
            `  pair tokens: ${book?.count || 0} pairs, TVL $${Number(book?.totalTvlUsd || 0).toFixed(0)}, skim $${Number(book?.protocolFees7dUsd || 0).toFixed(0)}`,
          );
        } catch (e) {
          console.warn(`[warn] pair tokens: ${e.message}`);
          carryPairTokens(revenueBreakdown, prevProjData.revenue, null);
        }
        try {
          const clock = await fetchClockIn({
            rpc,
            blockTime,
            ethPriceUsd: markets[projectKey]?.ethPriceUsd,
          });
          carryClockIn(revenueBreakdown, prevProjData.revenue, clock);
          console.log(
            `  clock in: ${clock?.rounds || 0} rounds, ${Number(clock?.ethDistributed || 0).toFixed(3)} ETH distributed, pot ${Number(clock?.ethPot || 0).toFixed(4)} ETH`,
          );
        } catch (e) {
          console.warn(`[warn] clock in: ${e.message}`);
          carryClockIn(revenueBreakdown, prevProjData.revenue, null);
        }
      }

      if (projectKey !== "cardwall" && revenueBreakdown) {
        const scale = conf.yieldMode === "oracle_wallet" && conf.oracleWeight
          ? totalNetworkWeight / conf.oracleWeight
          : 1;
        await attachRevenueHistory(projectKey, revenueBreakdown, scale, conf.yieldMode, prevProjData.revenue);
      }

      // Interns share $STONKBROKER; locked-LP scan stays on the parent page.
      // InternExchange is an NFT AMM, not a STONK Uniswap vault.
      let lockedLpData = projectKey === "interns"
        ? null
        : scanLockedStonkLiquidity(conf.tokenCa, markets[projectKey].tokenPriceUsd);
      if (projectKey === "stonk") {
          try {
            let smart = null;
            try {
              const idx = await gg.smartLps("stonk", {
                days: YIELD_LOOKBACK_DAYS,
                timeoutMs: 20_000,
                attempts: 2,
              });
              smart = await fromGgIndex(idx, {
                rpc,
                blockTime,
                ethPriceUsd: markets[projectKey]?.ethPriceUsd,
                tokenPrices,
                lookbackDays: YIELD_LOOKBACK_DAYS,
                knownVaults: prevProjData.revenue?.smartLp?.vaults || [],
              });
              if (smart?.unpriced) {
                console.warn("[warn] smart LP via gg-index: fees present but unpriced; chain walk");
                smart = null;
              }
            } catch (e) {
              console.warn(`[warn] smart LP via gg-index: ${e.message}`);
            }
            if (!smart?.vaults?.length || !(Number(smart.protocolFees7dUsd) > 0)) {
              const walked = await fetchSmartLps({
                rpc,
                blockTime,
                sevenDaysAgo,
                ethPriceUsd: markets[projectKey]?.ethPriceUsd,
                tokenPrices,
                lookbackDays: YIELD_LOOKBACK_DAYS,
                knownCas: (prevProjData.revenue?.smartLp?.vaults || []).map((v) => v.ca),
              });
              if (Number(walked?.protocolFees7dUsd) > 0) smart = walked;
              else if (!smart?.vaults?.length && walked?.vaults?.length && walked.feeWalkOk) smart = walked;
            }
            carrySmartLp(revenueBreakdown, prevProjData.revenue, smart);
          } catch (e) {
            console.warn(`[warn] smart LP fetch failed: ${e.message}`);
            carrySmartLp(revenueBreakdown, prevProjData.revenue, null);
          }
      }

      const todayStamp = dates.utcIso();
      overlayDailyStreams(dailySnapshots, revenueBreakdown, mappedTiers?.[0]?.dailyDates);
      mergeLiveTodayHistory(revenueBreakdown);
      const modeTvl = tvlByMode(revenueBreakdown?.smartLp?.vaults);
      const liveStars = (markets[projectKey].starFloorEth || []).map(Number).filter((n) => n > 0);
      stampLiveSnapshot(dailySnapshots, todayStamp, carrySnapshotTvl({
        nftFloorEth: markets[projectKey].nftFloorEth || 0,
        nftFloorUsd: (markets[projectKey].nftFloorEth || 0) * (markets[projectKey].ethPriceUsd || 0),
        ...(projectKey === "cardwall" && liveStars.length ? { starFloorEth: (markets[projectKey].starFloorEth || []).map((v) => (Number(v) > 0 ? Number(v) : null)) } : {}),
        tokenHolders: ownershipStats.stonkHolders == null && ownershipStats.tokenHolders == null
          ? null
          : (ownershipStats.stonkHolders || ownershipStats.tokenHolders || 0),
        nftHolders: ownershipStats.nftHolders == null ? null : ownershipStats.nftHolders,
        ammVaultNfts: ownershipStats.ammVaultNfts || 0,
        ownershipRatio: ownershipStats.ownershipRatio == null ? null : ownershipStats.ownershipRatio,
        activeCount: activationStats.activeCount || 0,
        percentActivated: activationStats.percentActivated || 0,
        tierActive: { ...(activationStats.breakdown || {}) },
        smartLpTvl: revenueBreakdown?.smartLp?.totalTvlUsd || 0,
        ...modeTvl,
        lockedStonk: lockedLpData?.totalStonkLocked || 0,
        lockedLpUsd: lockedLpData?.totalLpUsd || 0,
      }, dailySnapshots, todayStamp));

      let gacha = null;
      let rain = prevProjData.rain || null;
      if (projectKey === "cardwall") {
        gacha = prevProjData.gacha || null;
        try {
          gacha = preferPublishedGacha(await loadCardwallGacha(prevProjData), prevProjData.gacha);
          console.log(
            `  gacha: ${gacha.pulls} pulls, $${gacha.usd.toFixed(0)} ` +
              `(alley $${gacha.alley.usd.toFixed(0)}, claw $${gacha.claw.usd.toFixed(0)})`,
          );
        } catch (e) {
          console.warn(`[warn] gacha revenue: ${e.message}`);
        }
        try {
          rain = await fetchCardwallRain();
          console.log(
            `  rain: ${rain.drops.length} shown, ${rain.stats?.dropCount || "?"} paid out $${rain.stats?.paidOutUsd || 0}`,
          );
        } catch (e) {
          console.warn(`[warn] cardwall rain: ${e.message}`);
        }
      }

      let ammFlow = prevProjData.ammFlow || null;
      if (conf.ammCa && conf.nftCa) {
        try {
          const head = await rpc.blockNumber();
          const pinned = blockTime.anchors?.length ? blockTime.anchors[blockTime.anchors.length - 1][0] : head;
          await blockTime.ensureRange(rpc, Math.min(pinned, head), head);
          const fromTs = Math.floor(Date.now() / 1000) - 2 * 86400;
          const fresh = await walkAmmFlow({
            rpc,
            blockTime,
            nft: conf.nftCa,
            amm: conf.ammCa,
            fromBlock: blockTime.blockAt(fromTs),
            toBlock: head,
          });
          ammFlow = mergeAmmFlow(prevProjData.ammFlow, fresh);
          const inn = (fresh.entered || []).reduce((s, n) => s + n, 0);
          const out = (fresh.left || []).reduce((s, n) => s + n, 0);
          console.log(`  amm flow ${inn} in / ${out} out on the fresh window`);
        } catch (e) {
          console.warn(`[warn] ${projectKey} amm flow: ${e.message}`);
        }
      }

      finalJson.projects[projectKey] = {
        market: markets[projectKey],
        activation: activationStats,
        ownership: ownershipStats,
        tiers: mappedTiers,
        revenue: revenueBreakdown,
        ...(ammFlow ? { ammFlow } : {}),
        lockedLp: lockedLpData,
        ledger: ledger,
        ...(projectKey === "cardwall" ? { gacha, rain } : {}),
        ...(projectKey === "moods" && moodsCollector ? { collector: moodsCollector } : {}),
        underConstruction: projectKey === "interns"
          ? !internContractsReady(conf)
          : projectKey === "moods"
            ? !moodsContractsReady(conf)
            : conf.underConstruction,
        dailySnapshots: dailySnapshots,
        config: projectKey === "interns"
          ? {
              ticker: conf.ticker,
              unitValue: conf.unitValue,
              logo: conf.logo,
              nftCa: conf.nftCa,
              tokenCa: conf.tokenCa,
              activationCa: conf.activationCa || "",
              ammCa: conf.ammCa || "",
              clockInCa: conf.clockInCa || "",
              internEngineCa: conf.internEngineCa || "",
              internExchangeCa: conf.internExchangeCa || conf.ammCa || "",
              site: conf.site,
              maxSupply: conf.maxSupply,
              parentKey: "stonk",
            }
          : projectKey === "moods"
            ? {
                ticker: conf.ticker,
                unitValue: conf.unitValue,
                logo: conf.logo,
                nftCa: conf.nftCa,
                tokenCa: conf.tokenCa || "",
                activationCa: conf.activationCa || "",
                ammCa: conf.ammCa || "",
                site: conf.site,
                maxSupply: conf.maxSupply,
                openseaSlug: conf.openseaSlug || "",
                gvcCa: conf.gvcCa || "",
                cryoChamberCa: conf.cryoChamberCa || "",
              }
          : { ticker: conf.ticker, unitValue: conf.unitValue, logo: conf.logo, nftCa: conf.nftCa, tokenCa: conf.tokenCa }
      };
      if (projectKey === "stonk") stonkFetched = true;
      projectsOk++;
      } catch (e) {
        projectsFailed++;
        console.error(`[error] ${projectKey}: ${e.message}`);
        if (prevProjData && Object.keys(prevProjData).length) {
          finalJson.projects[projectKey] = prevProjData;
          console.warn(`[warn] ${projectKey}: carrying previous snapshot`);
        }
        if (projectKey === "cardwall" && finalJson.projects.cardwall) {
          try {
            const gacha = preferPublishedGacha(await loadCardwallGacha(prevProjData), prevProjData.gacha);
            finalJson.projects.cardwall = { ...finalJson.projects.cardwall, gacha };
            console.log(
              `  gacha: ${gacha.pulls} pulls, $${gacha.usd.toFixed(0)} ` +
                `(alley $${gacha.alley.usd.toFixed(0)}, claw $${gacha.claw.usd.toFixed(0)})`,
            );
          } catch (e2) {
            console.warn(`[warn] gacha revenue: ${e2.message}`);
          }
          try {
            const rain = await fetchCardwallRain();
            finalJson.projects.cardwall = { ...finalJson.projects.cardwall, rain };
            console.log(
              `  rain: ${rain.drops.length} shown, ${rain.stats?.dropCount || "?"} paid out $${rain.stats?.paidOutUsd || 0}`,
            );
          } catch (e2) {
            console.warn(`[warn] cardwall rain: ${e2.message}`);
          }
        }
      }
  }

  {
    const slices = {};
    for (const slug of Object.keys(NIGHTSHADES_FACTIONS)) {
      if (finalJson.projects[slug]) {
        slices[slug] = finalJson.projects[slug];
        delete finalJson.projects[slug];
      }
    }
    const rolled = rollupNightshades(slices, markets, previousData.projects?.nightshades);
    if (rolled) {
      finalJson.projects.nightshades = rolled;
      console.log(
        `\n--- NIGHTSHADES rollup ---  ${rolled.activation.activeCount} active / ${rolled.config.maxSupply}` +
        ` across ${Object.keys(rolled.factions || {}).length} factions`,
      );
      try {
        const night = await fetchNight(rpc, {
          ethPriceUsd,
          prev: previousData.projects?.nightshades?.night,
          blockTime,
        });
        finalJson.projects.nightshades.night = night;
        const fav = (night.favored || []).join("+") || "—";
        const hit = (night.struck || []).join("+") || "—";
        console.log(
          `  night #${night.nightId} ${night.phase}  favored ${fav}  struck ${hit}` +
          `  vault ${night.vaultWeth != null ? night.vaultWeth.toFixed(2) : "?"} WETH` +
          `  sunrise ${night.sunriseWeth != null ? night.sunriseWeth.toFixed(2) : "?"} WETH` +
          `  pools ${night.poolsWeth != null ? night.poolsWeth.toFixed(2) : "?"} WETH` +
          `  history ${night.history?.length || 0}`,
        );
      } catch (e) {
        const prevNight = previousData.projects?.nightshades?.night;
        if (prevNight) finalJson.projects.nightshades.night = prevNight;
        console.warn(`[warn] night: ${e.message}`);
      }
    }
  }

  {
    const stonk = finalJson.projects.stonk;
    const intern = finalJson.projects.interns;
    const internBurn = Math.round(Number(intern?.activation?.dualBurn?.totalBurnTokens) || 0);
    if (stonk?.activation?.dualBurn) {
      const total = Number(stonk.activation.dualBurn.totalBurnTokens) || 0;
      stonk.activation.dualBurn.internBurnTokens = internBurn;
      stonk.activation.dualBurn.brokerBurnTokens = Math.max(0, Math.round(total - internBurn));
      const today = dates.utcIso();
      const last = stonk.dailySnapshots?.[stonk.dailySnapshots.length - 1];
      if (last && dates.dateKey(last.date) === today) last.internBurnTokens = internBurn;
    }
  }

  {
    const stonk = finalJson.projects.stonk;
    const mancer = finalJson.projects.mancer;
    if (stonkFetched && stonk?.revenue && mancer?.revenue) {
      try {
        applyMancerShareToStonk(stonk, mancer);
        persistStreamDays("stonk", stonk.revenue);
        mergeLiveTodayHistory(stonk.revenue);
        overlayDailyStreams(stonk.dailySnapshots, stonk.revenue, stonk.tiers?.[0]?.dailyDates);
        console.log(
          `  stonk booster: civ + mancer 25% = $${(stonk.revenue.boosterUsd || 0).toFixed(0)}`,
        );
      } catch (e) {
        console.warn(`[warn] stonk booster share: ${e.message}`);
      }
    }
  }

  {
    const mancer = finalJson.projects.mancer;
    const stonk = finalJson.projects.stonk;
    const prevBooks = previousData.projects?.mancer?.books || null;
    try {
      const books = await fetchTraderBooks();
      if (mancer) {
        mancer.books = books;
        applyBooksRevenueToMancer(mancer, books);
        if (mancer.revenue) {
          mergeLiveTodayHistory(mancer.revenue);
          persistStreamDays("mancer", mancer.revenue);
        }
        console.log(
          `  books: ${books.counts?.total || 0} open, raise $${(books.raise?.raisedUsd || 0).toFixed(0)}, ` +
            `mancer close ${books.fees?.estimated ? "est" : "accrued"} $${(books.fees?.mancerUsd || 0).toFixed(0)}`,
        );
      }
      if (stonk?.revenue && books) {
        const credited = applyBooksShareToStonk(stonk, books);
        stonk.booksShare = {
          protocolAccruedUsd: books.fees?.protocolAccruedUsd || 0,
          protocolEstimatedUsd: books.fees?.protocolEstimatedUsd || 0,
          protocolUsd: books.fees?.protocolUsd || 0,
          estimated: !!books.fees?.estimated,
          closeBps: books.fees?.closeBps || 200,
          fetchedAt: books.fetchedAt,
        };
        if (credited > 0) {
          persistStreamDays("stonk", stonk.revenue);
          mergeLiveTodayHistory(stonk.revenue);
          overlayDailyStreams(stonk.dailySnapshots, stonk.revenue, stonk.tiers?.[0]?.dailyDates);
          console.log(`  stonk books close share: $${credited.toFixed(0)}`);
        }
      }
    } catch (e) {
      if (mancer && prevBooks) mancer.books = prevBooks;
      console.warn(`[warn] books: ${e.message}`);
    }
  }

  if (!projectsOk) {
    throw new Error(`every project failed (${projectsFailed}); refusing to rewrite data.json`);
  }

  try {
    await overlayIndexPrices(finalJson);
  } catch (e) {
    console.warn(`[warn] index prices: ${e.message}`);
  }
  if (projectsFailed) {
    console.warn(`[warn] ${projectsFailed} project(s) carried forward; ${projectsOk} rebuilt`);
  }

  // The commit step never runs if this process is killed. Leave time for it.
  // Underwater and onboarding are tail reads; yesterday's copy is still on
  // the project until the next hour replaces it.
  const publishByMs = 34 * 60 * 1000;
  if (Date.now() - runStarted > publishByMs) {
    console.warn(
      `[warn] ${Math.round((Date.now() - runStarted) / 60000)}m elapsed; publishing snapshots before underwater/onboarding`,
    );
    const carryUw = (proj, prev) => {
      if (!proj || !prev?.ownership?.underwater) return;
      proj.ownership = proj.ownership || {};
      if (!proj.ownership.underwater) proj.ownership.underwater = prev.ownership.underwater;
    };
    for (const [key, proj] of Object.entries(finalJson.projects)) {
      if (key === "nightshades") {
        for (const [id, fac] of Object.entries(proj.factions || {})) {
          carryUw(fac, previousData.projects?.nightshades?.factions?.[id]);
        }
      }
      carryUw(proj, previousData.projects?.[key]);
    }
    finalJson.onboarding = previousData.onboarding || emptySummary(previousData.onboarding);
  } else {
  try {
    const uw = [];
    const pushUw = (key, conf, project, tokenLeg, priceProject) => {
      if (!project || !conf?.nftCa) return;
      uw.push({
        key,
        conf,
        project,
        tokenLeg,
        priceProject: priceProject || project,
      });
    };
    pushUw("stonk", PROJECTS.stonk, finalJson.projects.stonk, true);
    pushUw("mancer", PROJECTS.mancer, finalJson.projects.mancer, true);
    pushUw("tickeryard", PROJECTS.tickeryard, finalJson.projects.tickeryard, true);
    pushUw("cardwall", PROJECTS.cardwall, finalJson.projects.cardwall, true);
    pushUw("mutualfun", PROJECTS.mutualfun, finalJson.projects.mutualfun, true);
    // NFT only. Interns lock parent $STONKBROKER to activate, but the bag itself
    // is a StonkBrokers position and is scored on that project.
    pushUw("interns", PROJECTS.interns, finalJson.projects.interns, false, finalJson.projects.stonk);
    for (const id of Object.keys(NIGHTSHADES_FACTIONS)) {
      pushUw(id, NIGHTSHADES_FACTIONS[id], finalJson.projects.nightshades?.factions?.[id], true);
    }
    const noteUnderwaterPending = (job) => {
      const prev = job.project.ownership?.underwater;
      if (prev?.caughtUp) return;
      job.project.ownership = job.project.ownership || {};
      job.project.ownership.underwater = { caughtUp: false };
      console.log(`  underwater ${job.key}: still catching up`);
    };
    for (const job of uw) {
      try {
        const nft = await gg.costPositions(job.conf.nftCa);
        if (!nft?.complete) {
          noteUnderwaterPending(job);
          continue;
        }
        let tokenPositions = [];
        if (job.tokenLeg) {
          const token = await gg.costPositions(job.conf.tokenCa);
          if (!token?.complete) {
            noteUnderwaterPending(job);
            continue;
          }
          tokenPositions = token.positions || [];
        }
        const summary = scoreFromPositions(job.project, {
          nftHolds: nft.holds || [],
          tokenPositions,
          tokenLeg: job.tokenLeg,
          priceProject: job.priceProject,
          amm: job.conf.ammCa,
        });
        job.project.ownership = job.project.ownership || {};
        job.project.ownership.underwater = summary;
        noteHolderMix(job.project, summary);
        await noteUnderwaterTape(gg, job);
        noteUnderwaterHistory(job.project, summary);
        console.log(
          `  underwater ${job.key}: ${summary.pct}% of ${summary.wallets} ` +
          `(nft ${summary.nftOnly}, token ${summary.tokenOnly}, both ${summary.both})`,
        );
      } catch (e) {
        console.warn(`[warn] underwater ${job.key}: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn(`[warn] underwater: ${e.message}`);
  }

  try {
    finalJson.onboarding = keepOnboardingHistory(previousData.onboarding, await foldOnboarding({
      rpc,
      blockTime,
      projects: PROJECTS,
      head: chainHead,
    }));
  } catch (e) {
    finalJson.onboarding = emptySummary(previousData.onboarding);
    console.warn(`[warn] onboarding: ${e.message}; carrying previous`);
  }
  }

  for (const [key, proj] of Object.entries(finalJson.projects)) {
    if (!proj) continue;
    if (key === "nightshades") {
      for (const [id, fac] of Object.entries(proj.factions || {})) stampPriceHistory(id, fac, markets);
    }
    stampPriceHistory(key, proj, markets);
  }

  try {
    await stampStonkAnvilValue(finalJson, previousData);
  } catch (e) {
    if (finalJson.projects?.stonk && previousData.projects?.stonk?.anvilValue) {
      finalJson.projects.stonk.anvilValue = previousData.projects.stonk.anvilValue;
    }
    console.warn(`[warn] anvil value: ${e.message}`);
  }

  const written = writeData(finalJson);
  console.log(`\n✓ Complete dashboard payload generated successfully -> ${written.join(", ")}`);
}

function noteHolderMix(project, summary) {
  const date = new Date().toISOString().slice(0, 10);
  const prev = Array.isArray(project.ownership?.holderMix) ? project.ownership.holderMix : [];
  const mix = prev.filter((row) => row?.date !== date);
  const nftOnly = summary.nftOnly || 0;
  const tokenOnly = summary.tokenOnly || 0;
  const both = summary.both || 0;
  mix.push({
    date,
    nftOnly,
    tokenOnly,
    both,
    wallets: nftOnly + tokenOnly + both,
    minUsd: summary.mixMinUsd || 1,
  });
  project.ownership.holderMix = mix.slice(-400);
}

async function noteUnderwaterTape(gg, job) {
  let tape = null;
  try {
    tape = await gg.holderCloses(job.key);
  } catch (e) {
    console.warn(`[warn] underwater tape ${job.key}: ${e.message}`);
    return;
  }
  const daily = scoreTape(job.project, tape, {
    tokenLeg: job.tokenLeg,
    priceProject: job.priceProject,
  });
  if (!daily.length) return;
  const today = new Date().toISOString().slice(0, 10);
  const prev = Array.isArray(job.project.ownership?.underwaterHistory) ? job.project.ownership.underwaterHistory : [];
  const todayHours = prev.filter((row) => String(row.at || "").startsWith(today));
  job.project.ownership.underwaterHistory = [...daily.filter((row) => row.at < today), ...todayHours].slice(-800);
  console.log(`  underwater tape ${job.key}: ${daily.length} days`);
}

function noteUnderwaterHistory(project, summary) {
  const at = `${new Date().toISOString().slice(0, 13)}:00`;
  const today = at.slice(0, 10);
  const prev = Array.isArray(project.ownership?.underwaterHistory) ? project.ownership.underwaterHistory : [];
  const daily = prev.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(String(row?.at || "")));
  const hours = prev.filter((row) => row?.at && row.at !== at && !/^\d{4}-\d{2}-\d{2}$/.test(String(row.at)));
  hours.push({
    at,
    pct: summary.pct,
    nftPct: summary.nftPct,
    tokenPct: summary.tokenPct,
    underwater: summary.underwater,
    wallets: summary.wallets,
    nftUnder: summary.nftUnder,
    nftWallets: summary.nftWallets,
    tokenUnder: summary.tokenUnder,
    tokenWallets: summary.tokenWallets,
  });
  // Once the daily tape is in, only today still needs an hourly point. Until
  // then the hour series is the whole line, so it keeps its month of points.
  const hourKeep = daily.length ? hours.filter((row) => String(row.at).startsWith(today)) : hours.slice(-720);
  project.ownership.underwaterHistory = [...daily.slice(-800), ...hourKeep];
}

async function overlayIndexPrices(payload) {
  const cache = priceDays.loadCache();
  const specs = [];
  for (const [key, conf] of Object.entries(PROJECTS)) {
    if (key === "interns" || key === "nightshades" || !conf?.tokenCa) continue;
    specs.push([key, conf.tokenCa, Number(conf.unitValue) || 0]);
  }
  for (const [key, conf] of Object.entries(NIGHTSHADES_FACTIONS)) {
    if (conf?.tokenCa) specs.push([key, conf.tokenCa, Number(conf.unitValue) || 0]);
  }
  for (const [key, token] of specs) {
    try {
      const body = await gg.dailyPrices(token, 365);
      const merged = priceDays.mergeCloses(cache[key], body?.prices);
      cache[key] = merged.byDate;
      if (merged.added) console.log(`  index prices ${key}: +${merged.added} days`);
    } catch (e) {
      console.warn(`[warn] index prices ${key}: ${e.message}`);
    }
  }
  priceDays.saveCache(cache);

  const apply = (key, project, unit, prepend) => {
    if (!project) return;
    const byDate = key === "interns" ? cache.stonk : cache[key];
    if (!byDate) return;
    const n = priceDays.ensureSnapshotDays(project, byDate, {
      unitValue: prepend ? unit : 0,
      prepend,
    });
    if (n) console.log(`  price days ${key}: ${n}`);
  };
  for (const [key, project] of Object.entries(payload.projects || {})) {
    if (key === "nightshades") {
      for (const [id, fac] of Object.entries(project?.factions || {})) {
        apply(id, fac, NIGHTSHADES_FACTIONS[id]?.unitValue || 0, true);
      }
    } else {
      apply(key, project, PROJECTS[key]?.unitValue || 0, key !== "interns");
    }
  }
}

function stampPriceHistory(key, proj, markets) {
  if (!proj) return;
  const livePx = markets?.[key]?.tokenPriceUsd || proj.market?.tokenPriceUsd || 0;
  proj.dailySnapshots = sanitizeDailySnapshots(proj.dailySnapshots, livePx);
  const cache = priceDays.loadCache();
  const byDate = key === "interns" ? cache.stonk : cache[key];
  if (!byDate || !Object.values(byDate).some((px) => Number(px) > 0)) return;
  if (key === "interns") {
    const days = new Set((proj.dailySnapshots || []).map((s) => String(s.date || "").slice(0, 10)));
    const filtered = {};
    for (const [day, px] of Object.entries(byDate)) {
      if (days.has(day)) filtered[day] = px;
    }
    priceDays.applyToProject(proj, filtered);
    return;
  }
  priceDays.applyToProject(proj, byDate);
}

async function rebuildActivations(keys) {
  const payload = readPreviousData();
  if (!payload?.projects) throw new Error("public/data.json is missing projects");
  const want = keys.length ? keys : ["stonk", "interns"];
  const latest = await rpc.blockNumber();
  const genesis = Math.min(
    ...want.map((k) => Number((PROJECTS[k] || NIGHTSHADES_FACTIONS[k])?.genesisBlock) || latest),
  );
  try {
    await blockTime.ensureRange(rpc, genesis, latest);
  } catch (e) {
    console.warn(`[warn] block-time anchors: ${e.message}`);
  }
  for (const key of want) {
    const conf = PROJECTS[key] || NIGHTSHADES_FACTIONS[key];
    if (!conf?.activationCa) {
      console.warn(`[warn] skip ${key}: no activationCa`);
      continue;
    }
    console.log(`rebuilding activations ${key}…`);
    const next = await fetchActivations(key, conf);
    const prev = payload.projects[key]?.activation || {};
    payload.projects[key].activation = { ...prev, ...next };
    console.log(
      `  ${key} T4 ALL act=${next.tierStats.T4.allTime.act} up=${next.tierStats.T4.allTime.up} deact=${next.tierStats.T4.allTime.deact} current=${next.breakdown.T4}`,
    );
  }
  const written = writeData(payload);
  console.log(`wrote ${written.join(", ")}`);
}

async function refreshCardWall() {
  const payload = readPreviousData();
  const proj = payload?.projects?.cardwall;
  if (!proj) throw new Error("public/data.json has no cardwall project");
  const conf = PROJECTS.cardwall;
  const market = proj.market || {};
  const head = await rpc.blockNumber();
  await blockTime.ensureRange(rpc, conf.genesisBlock, head);
  const activation = await fetchCardWallLiveActivations(conf, proj.activation || {});
  const staking = await fetchCardWallStaking(conf, market.tokenPriceUsd || 0);
  const ledger = proj.ledger || {};
  const rain = rainAnnualFromLedger(ledger);
  let stakeW = 0;
  let rainW = 0;
  for (const t of conf.tiers) {
    const n = activation.breakdown[t.id] || 0;
    stakeW += n * t.weight;
    rainW += n * (t.rainWeight || 0);
  }
  const px = market.tokenPriceUsd || 0;
  const eth = market.ethPriceUsd || 0;
  const floor = market.nftFloorEth || 0;
  const prevTiers = proj.tiers || [];
  proj.tiers = conf.tiers.map((t) => {
    const prev = prevTiers.find((x) => x.tier === t.id) || {};
    const stakeAnnual = stakeW > 0 ? staking.usd30 * (365 / 30) * (t.weight / stakeW) : 0;
    const rainAnnual = rainW > 0 ? rain.annual * ((t.rainWeight || 0) / rainW) : 0;
    return {
      ...prev,
      tier: t.id,
      name: t.name,
      reqTokens: t.reqTokens,
      multiplier: `${(t.weight / 100).toFixed(2)}x`,
      weight: t.weight,
      rainWeight: t.rainWeight,
      trackedAnnualYieldUsd: stakeAnnual + rainAnnual,
    };
  });
  proj.activation = activation;
  proj.revenue = {
    ...(proj.revenue || {}),
    holderStaking30dUsd: staking.usd30,
    holderStakingLifeUsd: staking.usdLife,
    holderRainUsd: ledger.deliveredUsd || 0,
    holderRainAnnualUsd: +rain.annual.toFixed(2),
    holderRainWindow: rain.window,
  };
  const start = ledger.firstDeliveredAt || ledger.firstRecordedAt || Math.floor(Date.now() / 1000);
  let cum = 0;
  let cumStake = 0;
  const deliveredByDate = new Map();
  (ledger.historyDates || []).forEach((d, i) => deliveredByDate.set(d, ledger.historyDelivered?.[i] || 0));
  const tsByDate = new Map();
  (ledger.historyDates || []).forEach((d, i) => tsByDate.set(d, ledger.historyTs?.[i] || 0));
  proj.dailySnapshots = (proj.dailySnapshots || []).map((snap, i) => {
    const date = snap.date;
    cum += deliveredByDate.get(date) || 0;
    cumStake += staking.byDay.get(date) || 0;
    const dayTs = tsByDate.get(date) || (start + i * 86400);
    const elapsed = Math.max(1, (dayTs - start) / 86400);
    const annualNet = cum * (365 / elapsed);
    const stakeAnnualNow = cumStake * (365 / elapsed);
    return {
      ...snap,
      activeCount: activation.activeCount,
      percentActivated: activation.percentActivated,
      tierActive: { ...activation.breakdown },
      tiers: proj.tiers.map((t) => {
        const rainPart = rainW > 0 ? annualNet * ((t.rainWeight || 0) / rainW) : 0;
        const stakePart = stakeW > 0 ? stakeAnnualNow * (t.weight / stakeW) : 0;
        const annual = rainPart + stakePart;
        const totalCost = ((t.floorEth || floor) * eth) + (t.reqTokens * px);
        const roi = totalCost > 0 ? (annual / totalCost) * 100 : 0;
        return { tier: t.tier, roi, yieldUsd: annual };
      }),
    };
  });
  const written = writeData(payload);
  console.log(
    `cardwall holders: staking $${staking.usd30.toFixed(0)}/30d, rain $${(ledger.deliveredUsd || 0).toFixed(0)} delivered, ` +
    `active ${activation.activeCount} (${activation.breakdown.T0}/${activation.breakdown.T1}/${activation.breakdown.T2}/${activation.breakdown.T3}/${activation.breakdown.T4})`,
  );
  console.log(`wrote ${written.join(", ")}`);
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--activations") {
    rebuildActivations(argv.slice(1)).catch((err) => { console.error(err); process.exit(1); });
  } else if (argv[0] === "--cardwall") {
    refreshCardWall().catch((err) => { console.error(err); process.exit(1); });
  } else {
    run().catch((err) => { console.error(err); process.exit(1); });
  }
}
