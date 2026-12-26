// Holder counts from the chain, used when gg-index has not folded a contract.
//
// An NFT count walks ownerOf. An ERC-20 count replays Transfer logs into
// balances and keeps the fold on disk, so the hour after the first scan only
// reads the new window. A scan that stops short of head throws: a partial
// holder count looks the same as a finished one.

const fs = require("fs");
const path = require("path");
const { SEL, TOPIC, decodeUint, topicAddr } = require("./rpc.cjs");

const ZERO = "0x0000000000000000000000000000000000000000";
const CACHE_VERSION = 1;

function cachePath(address) {
  return path.join(__dirname, "..", "cache", `holders-${String(address).toLowerCase()}.json`);
}

function loadFold(address) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(address), "utf8"));
    if (!raw || raw.v !== CACHE_VERSION || raw.address !== String(address).toLowerCase()) return null;
    return {
      v: CACHE_VERSION,
      address: raw.address,
      cursor: Number(raw.cursor) || 0,
      decimals: Number(raw.decimals),
      balances: raw.balances && typeof raw.balances === "object" ? raw.balances : {},
    };
  } catch {
    return null;
  }
}

function saveFold(fold) {
  const file = cachePath(fold.address);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fold));
  fs.renameSync(tmp, file);
}

function ownerFromWord(word) {
  if (!word || word === "0x" || word.length < 66) return null;
  return ("0x" + word.slice(-40)).toLowerCase();
}

/**
 * Unique owners of an ERC-721, by walking token ids.
 * Ids that revert are skipped: a burned seat has no owner.
 */
async function countNftHolders(rpc, nftCa, { fromId = null, toId = null } = {}) {
  const ownerSel = "0x6352211e"; // ownerOf(uint256)
  const idWord = (n) => ownerSel + BigInt(n).toString(16).padStart(64, "0");
  let start = fromId;
  let end = toId;
  if (start == null || end == null) {
    const supplyHex = await rpc.calls([{ to: nftCa, data: SEL.totalSupply }]);
    const supply = Number(decodeUint(supplyHex[0]) || 0n);
    if (!(supply > 0) || supply > 20_000) throw new Error(`nft supply ${supply} is not a walkable collection`);
    const zero = await rpc.calls([{ to: nftCa, data: idWord(0) }]);
    const one = await rpc.calls([{ to: nftCa, data: idWord(1) }]);
    const zeroOwner = ownerFromWord(zero[0]);
    const oneOwner = ownerFromWord(one[0]);
    if (zeroOwner && zeroOwner !== ZERO) {
      start = 0;
      end = supply - 1;
    } else if (oneOwner) {
      start = 1;
      end = supply;
    } else {
      start = 0;
      end = supply;
    }
  }
  if (!(end >= start) || end - start > 20_000) throw new Error(`nft id range ${start}-${end} is not a walkable collection`);

  const calls = [];
  for (let id = start; id <= end; id++) {
    calls.push({ to: nftCa, data: ownerSel + BigInt(id).toString(16).padStart(64, "0") });
  }
  const raw = await rpc.calls(calls);
  const owners = new Set();
  let seen = 0;
  for (const word of raw) {
    const owner = ownerFromWord(word);
    if (!owner || owner === ZERO) continue;
    owners.add(owner);
    seen += 1;
  }
  if (!seen) throw new Error(`nft owner walk for ${nftCa} returned no owners`);
  return owners.size;
}

async function decimalsOf(rpc, token) {
  const raw = await rpc.calls([{ to: token, data: SEL.decimals }]);
  const n = decodeUint(raw[0]);
  if (n == null) throw new Error(`decimals() failed for ${token}`);
  return Number(n);
}

function applyTransfer(balances, from, to, amount) {
  if (from && from !== ZERO) {
    const prev = BigInt(balances[from] || "0");
    const next = prev - amount;
    if (next > 0n) balances[from] = next.toString();
    else delete balances[from];
  }
  if (to && to !== ZERO) {
    const prev = BigInt(balances[to] || "0");
    balances[to] = (prev + amount).toString();
  }
}

function holderCount(balances, decimals) {
  const floor = 10n ** BigInt(decimals);
  let n = 0;
  for (const [addr, raw] of Object.entries(balances)) {
    if (!addr || addr === ZERO) continue;
    if (BigInt(raw) >= floor) n += 1;
  }
  return n;
}

/**
 * ERC-20 holders with at least one whole token.
 * Resumes from the cached fold. Throws if the log walk does not reach head.
 */
async function countTokenHolders(rpc, tokenCa, fromBlock) {
  const address = String(tokenCa).toLowerCase();
  const head = await rpc.blockNumber();
  const decimals = await decimalsOf(rpc, address);
  let fold = loadFold(address);
  if (!fold || fold.decimals !== decimals || fold.cursor < fromBlock - 1) {
    fold = { v: CACHE_VERSION, address, cursor: fromBlock - 1, decimals, balances: {} };
  }
  const start = Math.max(fromBlock, fold.cursor + 1);
  if (start <= head) {
    const logs = await rpc.getLogs({
      address,
      fromBlock: start,
      toBlock: head,
      topics: [TOPIC.transfer],
    });
    logs.sort((a, b) => {
      const bn = parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16);
      if (bn) return bn;
      return parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16);
    });
    for (const log of logs) {
      const amount = decodeUint(log.data) ?? 0n;
      applyTransfer(fold.balances, topicAddr(log.topics[1]), topicAddr(log.topics[2]), amount);
    }
    fold.cursor = head;
    saveFold(fold);
  }
  if (fold.cursor < head) throw new Error(`holder fold for ${address} stopped at ${fold.cursor}`);
  return holderCount(fold.balances, decimals);
}

module.exports = {
  countNftHolders,
  countTokenHolders,
};
