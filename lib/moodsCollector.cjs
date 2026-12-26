// Mood freeze and Stone counts from the published metadata.
//
// The collection has no frozen() view. Each Mood's metadata State is the
// collector result: Drifting, Frozen (100k $STOKED locked the look), or
// Stone (1M $STOKED burned, one 1-of-1 per expression). A failed read
// leaves that id out rather than guessing.

const fs = require("fs");
const path = require("path");

const METADATA = "https://moods.goodvibesclub.fun/metadata/";
const CACHE = path.join(__dirname, "..", "cache", "moods-states.json");
const SUPPLY = 3333;

function stateOf(body) {
  const attrs = Array.isArray(body?.attributes) ? body.attributes : [];
  const state = attrs.find((row) => row && row.trait_type === "State");
  const value = String(state?.value || "").trim();
  return value || null;
}

async function fetchState(id) {
  const res = await fetch(`${METADATA}${id}`, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`mood ${id} ${res.status}`);
  return stateOf(await res.json());
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const n = Math.min(limit, items.length);
  if (n > 0) await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    return raw && typeof raw.states === "object" ? raw.states : {};
  } catch {
    return {};
  }
}

function writeCache(states) {
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  const tmp = `${CACHE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: new Date().toISOString(), states }));
  fs.renameSync(tmp, CACHE);
}

/**
 * Count Frozen and Stone Moods. Refetches every id: a freeze changes State.
 * Ids that fail stay on the previous State when one was recorded.
 */
async function fetchMoodCollector({ supply = SUPPLY } = {}) {
  const prev = readCache();
  const ids = Array.from({ length: supply }, (_, i) => i + 1);
  let failed = 0;
  const states = { ...prev };
  await mapPool(ids, 8, async (id) => {
    try {
      const state = await fetchState(id);
      if (state) states[id] = state;
      else failed += 1;
    } catch {
      failed += 1;
    }
  });
  writeCache(states);

  let frozen = 0;
  let stone = 0;
  let drifting = 0;
  let known = 0;
  for (const id of ids) {
    const state = states[id];
    if (!state) continue;
    known += 1;
    if (state === "Frozen") frozen += 1;
    else if (state === "Stone") stone += 1;
    else if (state === "Drifting") drifting += 1;
  }
  if (known < supply) {
    throw new Error(`mood states ${known}/${supply}, ${failed} reads failed`);
  }
  return {
    frozen,
    stone,
    drifting,
    known,
    source: "metadata",
    fetchedAt: new Date().toISOString(),
  };
}

module.exports = { fetchMoodCollector, stateOf };
