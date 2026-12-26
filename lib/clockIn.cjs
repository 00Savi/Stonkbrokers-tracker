// Broker Clock In rounds. 4.0 is the live engine (2026-12-17). 3.0 is retired
// and its finished rounds stay in the book. Round numbers restart on 4.0, so
// each row is keyed by engine and round.
//
// Anyone can crank the engine once the ETH pot clears the minimum. The round
// tallies each activated broker's election, swaps the pot into those assets,
// and credits seats by tier weight. RoundOpened carries the pot. TallyFinished
// carries demand per menu slot. A slot's ETH is pot * demand / sum(demand).
// Per-broker CreditAccrued logs are the delivery detail and are not walked.

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const dates = require("./dates.cjs");

const ENGINE_V3 = "0xf4129019d8838f2555bdc8ecb3024a02145dbc58";
const ENGINE = "0x8041d6dd2d487b72d1d038d9cbefe7f05f19d921";
const INTERN_ENGINE_V3 = "0xf90a384936af8e6fd1c6c0f9ca804da5395bc059";
const INTERN_ENGINE = "0x270479b1ff0ed3cb9e521597fbb2d51f51eb54fe";
const SITE = "https://stonkbrokers.io/clock-in";
const START_BLOCK_V3 = 65_000_000;
// Broker round 1 opened at 140350192 and intern round 1 at 140289496.
const START_BLOCK_V4 = 140_200_000;
const CACHE_FILE = path.join(__dirname, "..", "cache", "clockin_broker.json");
const RECENT = 12;
const ZERO = "0x0000000000000000000000000000000000000000";

const FACE = new ethers.Interface([
  "event RoundOpened(uint256 indexed round, uint256 potWei, uint256 totalWeight, uint32 menuVersion)",
  "event RoundFinished(uint256 indexed round, uint256 recipients)",
  "event RoundCancelled(uint256 indexed round, uint8 atPhase, uint256 atCursor)",
  "event TallyFinished(uint256 indexed round, uint256[17] demandScaled)",
  "function ethPot() view returns (uint256)",
  "function minDropWei() view returns (uint256)",
  "function currentRound() view returns (uint256)",
  "function menuVersion() view returns (uint32)",
  "function getMenu() view returns (address[])",
  "function symbol() view returns (string)",
]);

const TOPIC = [
  FACE.getEvent("RoundOpened").topicHash,
  FACE.getEvent("RoundFinished").topicHash,
  FACE.getEvent("RoundCancelled").topicHash,
  FACE.getEvent("TallyFinished").topicHash,
];

function emptyBook() {
  return {
    ok: false,
    engine: ENGINE,
    retiredEngine: ENGINE_V3,
    site: SITE,
    rounds: 0,
    ethDistributed: 0,
    ethPot: 0,
    minDropEth: 0,
    assets: [],
    menu: [],
    recent: [],
  };
}

function emptyLeg() {
  return { cursor: 0, scannedFrom: 0, rounds: {}, menu: [] };
}

function migrateCache(raw) {
  if (!raw || typeof raw !== "object") return { v3: emptyLeg(), v4: emptyLeg() };
  if (raw.v3 || raw.v4) {
    return {
      v3: {
        cursor: Number(raw.v3?.cursor) || 0,
        scannedFrom: Number(raw.v3?.scannedFrom) || 0,
        rounds: raw.v3?.rounds && typeof raw.v3.rounds === "object" ? raw.v3.rounds : {},
        menu: Array.isArray(raw.v3?.menu) ? raw.v3.menu : [],
      },
      v4: {
        cursor: Number(raw.v4?.cursor) || 0,
        scannedFrom: Number(raw.v4?.scannedFrom) || 0,
        rounds: raw.v4?.rounds && typeof raw.v4.rounds === "object" ? raw.v4.rounds : {},
        menu: Array.isArray(raw.v4?.menu) ? raw.v4.menu : [],
      },
    };
  }
  // Pre-4.0 cache keyed rounds by number on the 3.0 engine only.
  return {
    v3: {
      cursor: Number(raw.cursor) || 0,
      scannedFrom: Number(raw.scannedFrom) || 0,
      rounds: raw.rounds && typeof raw.rounds === "object" ? raw.rounds : {},
      menu: Array.isArray(raw.menu) ? raw.menu : [],
    },
    v4: emptyLeg(),
  };
}

function loadCache() {
  try {
    return migrateCache(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")));
  } catch {
    return { v3: emptyLeg(), v4: emptyLeg() };
  }
}

function saveCache(cache) {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
}

function slot(rounds, id) {
  const key = String(id);
  if (!rounds[key]) rounds[key] = { round: Number(key) };
  return rounds[key];
}

function blockOf(log) {
  const n = log.blockNumber;
  if (typeof n === "number") return n;
  return parseInt(n, 16);
}

function applyLog(rounds, parsed, blockNumber) {
  const name = parsed.name;
  const id = parsed.args.round;
  const row = slot(rounds, id);
  if (name === "RoundOpened") {
    row.potWei = parsed.args.potWei.toString();
    row.totalWeight = parsed.args.totalWeight.toString();
    row.menuVersion = Number(parsed.args.menuVersion);
    row.openedBlock = blockNumber;
  } else if (name === "RoundFinished") {
    row.recipients = Number(parsed.args.recipients);
    row.finishedBlock = blockNumber;
  } else if (name === "RoundCancelled") {
    row.cancelled = true;
  } else if (name === "TallyFinished") {
    row.demand = parsed.args.demandScaled.map((v) => v.toString());
  }
}

function weiToEth(wei) {
  const n = Number(wei);
  return Number.isFinite(n) ? n / 1e18 : 0;
}

/** ETH each menu slot received from one pot. Slots with no demand are omitted. */
function splitPot(potWei, demand) {
  const pot = BigInt(potWei || 0);
  const parts = (demand || []).map((v) => BigInt(v || 0));
  const sum = parts.reduce((acc, n) => acc + n, 0n);
  if (pot <= 0n || sum <= 0n) return [];
  return parts.map((d, i) => ({
    index: i,
    eth: d > 0n ? Number((pot * d) / sum) / 1e18 : 0,
  })).filter((row) => row.eth > 0);
}

function roundRows(leg, generation, menu, live, px, bySymbol) {
  const recent = [];
  let ethDistributed = 0;
  let ethPerEngineWeight = 0;
  let counted = 0;
  const rows = Object.values(leg.rounds || {}).sort((a, b) => a.round - b.round);
  for (const row of rows) {
    if (row.cancelled || !(Number(row.recipients) > 0) || !row.potWei) continue;
    const potEth = weiToEth(row.potWei);
    if (!(potEth > 0)) continue;
    counted += 1;
    ethDistributed += potEth;
    const totalWeight = Number(row.totalWeight);
    if (totalWeight > 0) ethPerEngineWeight += potEth / totalWeight;
    const mix = splitPot(row.potWei, row.demand).map((part) => {
      const token = menu[part.index] || {};
      const symbol = token.symbol || `Slot ${part.index + 1}`;
      return {
        symbol,
        address: token.address || "",
        eth: +part.eth.toFixed(6),
        share: potEth > 0 ? +(part.eth / potEth).toFixed(4) : 0,
      };
    }).sort((a, b) => b.eth - a.eth);
    for (const part of mix) {
      const cur = bySymbol.get(part.symbol) || { symbol: part.symbol, address: part.address, eth: 0 };
      cur.eth += part.eth;
      if (part.address) cur.address = part.address;
      bySymbol.set(part.symbol, cur);
    }
    const block = row.finishedBlock || row.openedBlock;
    recent.push({
      id: `${generation}:${row.round}`,
      generation,
      round: row.round,
      block: block || 0,
      date: block ? dates.utcIsoFromTs(live.blockTimeAt(block)) : "",
      potEth: +potEth.toFixed(6),
      recipients: row.recipients,
      unit: totalWeight > 0 ? potEth / totalWeight : 0,
      top: mix[0]?.symbol || "",
      assets: mix,
    });
  }
  return { recent, ethDistributed, ethPerEngineWeight, counted, px };
}

function buildBook(cache, live, ethPriceUsd) {
  const legs = cache?.v3 || cache?.v4 ? cache : migrateCache(cache);
  const px = Number(ethPriceUsd) || 0;
  const bySymbol = new Map();
  const v3 = roundRows(legs.v3 || emptyLeg(), "3.0", legs.v3?.menu || [], live, px, bySymbol);
  const v4 = roundRows(legs.v4 || emptyLeg(), "4.0", legs.v4?.menu || [], live, px, bySymbol);
  const recent = [...v3.recent, ...v4.recent].sort((a, b) => (a.block - b.block) || (a.round - b.round));
  const counted = v3.counted + v4.counted;
  const ethDistributed = v3.ethDistributed + v4.ethDistributed;
  const ethPerEngineWeight = v3.ethPerEngineWeight + v4.ethPerEngineWeight;
  const assets = [...bySymbol.values()]
    .map((row) => ({
      symbol: row.symbol,
      address: row.address,
      eth: +row.eth.toFixed(6),
      usd: px > 0 ? +(row.eth * px).toFixed(2) : 0,
      share: ethDistributed > 0 ? +(row.eth / ethDistributed).toFixed(4) : 0,
    }))
    .sort((a, b) => b.eth - a.eth);
  const menu = (legs.v4?.menu || []).map((row) => ({
    symbol: row.symbol,
    address: row.address,
  }));
  return {
    ok: counted > 0,
    engine: ENGINE,
    retiredEngine: ENGINE_V3,
    site: SITE,
    rounds: counted,
    ethDistributed: +ethDistributed.toFixed(6),
    ethPerEngineWeight,
    ethUsd: px > 0 ? +(ethDistributed * px).toFixed(2) : 0,
    ethPot: weiToEth(live.ethPotWei),
    minDropEth: weiToEth(live.minDropWei),
    currentRound: live.currentRound,
    assets,
    menu,
    history: recent.slice().reverse(),
    recent: recent.slice(-RECENT).reverse(),
  };
}

async function readMenu(rpc, engine, cacheMenu) {
  const [menuRaw, versionRaw] = await rpc.calls([
    { to: engine, data: FACE.encodeFunctionData("getMenu", []) },
    { to: engine, data: FACE.encodeFunctionData("menuVersion", []) },
  ]);
  let menu = [];
  let version = 0;
  try {
    menu = FACE.decodeFunctionResult("getMenu", menuRaw)[0].map((a) => String(a).toLowerCase());
    version = Number(FACE.decodeFunctionResult("menuVersion", versionRaw)[0]);
  } catch (e) {
    console.warn(`[warn] clock in menu: ${e.message}`);
    return cacheMenu || [];
  }
  const same = cacheMenu?.length === menu.length
    && cacheMenu.every((row, i) => row.address === menu[i] && row.symbol && row.version === version);
  if (same) return cacheMenu;
  const tokenCalls = menu
    .map((to, i) => ({ to, i }))
    .filter((row) => row.to !== ZERO);
  const raw = tokenCalls.length
    ? await rpc.calls(tokenCalls.map((row) => ({ to: row.to, data: FACE.encodeFunctionData("symbol", []) })))
    : [];
  const symbolAt = new Map();
  tokenCalls.forEach((row, n) => {
    try { symbolAt.set(row.i, FACE.decodeFunctionResult("symbol", raw[n])[0]); } catch { symbolAt.set(row.i, ""); }
  });
  return menu.map((address, i) => {
    if (address === ZERO) return { address, symbol: "ETH", version };
    const symbol = symbolAt.get(i) || "";
    return { address, symbol: symbol || address.slice(0, 6), version };
  });
}

async function scanLeg(rpc, leg, engine, startBlock, head) {
  const pull = async (from, to) => {
    if (from > to) return;
    const logs = await rpc.getLogs({
      address: engine,
      fromBlock: from,
      toBlock: to,
      topics: [TOPIC],
    });
    for (const log of logs) {
      let parsed;
      try { parsed = FACE.parseLog(log); } catch { continue; }
      applyLog(leg.rounds, parsed, blockOf(log));
    }
  };
  const scannedFrom = Number(leg.scannedFrom) || 0;
  if (!scannedFrom || scannedFrom > startBlock) {
    const prefixTo = scannedFrom ? scannedFrom - 1 : (Number(leg.cursor) || 0);
    if (prefixTo >= startBlock) await pull(startBlock, Math.min(prefixTo, head));
  }
  const tailFrom = Math.max((Number(leg.cursor) || 0) + 1, startBlock);
  if (tailFrom <= head) await pull(tailFrom, head);
  leg.scannedFrom = startBlock;
  leg.cursor = head;
}

async function fetchClockIn({ rpc, blockTime, ethPriceUsd }) {
  const head = await rpc.blockNumber();
  const cache = loadCache();
  await scanLeg(rpc, cache.v3, ENGINE_V3, START_BLOCK_V3, head);
  await scanLeg(rpc, cache.v4, ENGINE, START_BLOCK_V4, head);
  cache.v3.menu = await readMenu(rpc, ENGINE_V3, cache.v3.menu);
  cache.v4.menu = await readMenu(rpc, ENGINE, cache.v4.menu);
  saveCache(cache);

  const [potRaw, minRaw, curRaw] = await rpc.calls([
    { to: ENGINE, data: FACE.encodeFunctionData("ethPot", []) },
    { to: ENGINE, data: FACE.encodeFunctionData("minDropWei", []) },
    { to: ENGINE, data: FACE.encodeFunctionData("currentRound", []) },
  ]);
  const live = {
    ethPotWei: FACE.decodeFunctionResult("ethPot", potRaw)[0],
    minDropWei: FACE.decodeFunctionResult("minDropWei", minRaw)[0],
    currentRound: Number(FACE.decodeFunctionResult("currentRound", curRaw)[0]),
    blockTimeAt: (block) => blockTime.at(block),
  };
  return buildBook(cache, live, ethPriceUsd);
}

module.exports = {
  fetchClockIn,
  buildBook,
  splitPot,
  migrateCache,
  ENGINE,
  ENGINE_V3,
  INTERN_ENGINE,
  INTERN_ENGINE_V3,
  SITE,
};
