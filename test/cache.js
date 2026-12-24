/* Offline checks for the channel cache (src/store.js, src/score.js), with an
 * in-memory storage.local and a stubbed OBTube. No network needed. */
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const dir = path.join(__dirname, "..", "src");
const MAX_CHANNELS = 400;

let fails = 0;
function eq(actual, expected, label) {
  const ok = actual === expected;
  if (!ok) fails++;
  console.log((ok ? "ok   " : "FAIL ") + label + "  -> " + actual + (ok ? "" : " (expected " + expected + ")"));
}

/* Like the real one: asynchronous, and values are copied in and out. */
function memoryStorage(data) {
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return {
    data,
    async get(keys) {
      await tick();
      const out = {};
      const wanted = keys === null ? Object.keys(data) : [].concat(keys);
      for (const k of wanted) if (k in data) out[k] = copy(data[k]);
      return out;
    },
    async set(obj) {
      await tick();
      Object.assign(data, copy(obj));
    },
    async remove(keys) {
      await tick();
      for (const k of [].concat(keys)) delete data[k];
    }
  };
}

/* One tab: its own globals, storage shared with the other tabs. */
function openTab(storage, tube) {
  const box = { console, browser: { storage: { local: storage } }, OBTube: tube || {} };
  vm.createContext(box);
  for (const f of ["parse.js", "store.js", "score.js"]) {
    vm.runInContext(fs.readFileSync(path.join(dir, f), "utf8"), box, { filename: f });
  }
  return box;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const baselines = (storage) => Object.keys(storage.data).filter((k) => k.startsWith("bl:"));
const blob = (fetchedAt) => ({ v: 2, fetchedAt, size: 30, video: [], short: null });
const range = (n) => Array.from({ length: n }, (_, i) => i);

/* Everything that is not a baseline and must survive any cleanup. */
const KEEP = {
  settings: { baselineSize: 30 },
  library: { v: 1, projects: [], items: [{ videoId: "saved" }] },
  "ch:@someone": "UCsomeone"
};
function eqKept(storage, label) {
  eq(Object.keys(KEEP).every((k) => JSON.stringify(storage.data[k]) === JSON.stringify(KEEP[k])), true, label);
}

async function indexTests() {
  console.log("--- cache index ---");
  let storage = memoryStorage({});
  let tab = openTab(storage);
  await Promise.all(range(4).map((i) => tab.OBStore.writeBaseline("UC" + i, blob(Date.now()))));
  eq((await tab.OBStore.stats()).channels, 4, "parallel writes all reach the index");

  storage = memoryStorage({ ...KEEP });
  tab = openTab(storage);
  for (let i = 0; i < 600; i += 4) {
    await Promise.all(range(4).map((j) => tab.OBStore.writeBaseline("UC" + (i + j), blob(Date.now()))));
  }
  await settle();
  eq(baselines(storage).length <= MAX_CHANNELS, true,
    "600 channels, 4 at a time, stay within the limit (" + baselines(storage).length + " stored)");
  eq("bl:UC599" in storage.data, true, "the newest channel is kept");
  eqKept(storage, "settings, library and channel ids are kept");

  /* Two tabs still overwrite each other's index now and then, so baselines
   * the index does not know about have to be found when pruning. */
  const data = { ...KEEP, blIndex: {} };
  range(50).forEach((i) => { data["bl:UClost" + i] = blob(1000 + i); });
  range(MAX_CHANNELS).forEach((i) => {
    data["bl:UC" + i] = blob(5000 + i);
    data.blIndex["UC" + i] = 5000 + i;
  });
  storage = memoryStorage(data);
  tab = openTab(storage);
  await tab.OBStore.writeBaseline("UCnew", blob(Date.now()));
  await settle();
  eq(baselines(storage).length <= MAX_CHANNELS, true,
    "pruning counts baselines missing from the index (" + baselines(storage).length + " stored)");
  eq(baselines(storage).some((k) => k.startsWith("bl:UClost")), false, "the oldest ones go first, indexed or not");
  eq("bl:UCnew" in storage.data, true, "the channel just written is kept");
  eq((await tab.OBStore.stats()).channels, baselines(storage).length, "index matches what is stored");
  eqKept(storage, "settings, library and channel ids are kept");

  /* An index that lists more than is stored must not cause a mass removal. */
  const sparse = { blIndex: {} };
  range(MAX_CHANNELS).forEach((i) => { sparse.blIndex["UCgone" + i] = 1000 + i; });
  range(100).forEach((i) => { sparse["bl:UC" + i] = blob(5000 + i); });
  storage = memoryStorage(sparse);
  tab = openTab(storage);
  await tab.OBStore.writeBaseline("UCnew", blob(Date.now()));
  await settle();
  eq(baselines(storage).length, 101, "nothing is removed while the stored count is under the limit");

  storage = memoryStorage({ ...KEEP, "bl:UClost": blob(1000), "bl:UC1": blob(1000), blIndex: { UC1: 1000 } });
  tab = openTab(storage);
  await tab.OBStore.clearBaselines();
  eq(baselines(storage).length, 0, "clearing the cache also removes baselines missing from the index");
  eqKept(storage, "settings, library and channel ids are kept");
}

/* Channel tabs answered from `answers` (tab -> videos, or an Error to throw). */
function fakeTube(answers) {
  const calls = [];
  return {
    calls,
    async channelTab(channelId, tab) {
      calls.push(tab);
      if (answers[tab] instanceof Error) throw answers[tab];
      return answers[tab];
    }
  };
}

async function failureTests() {
  console.log("\n--- failed channel requests ---");
  const video = (id) => ({ videoId: id, title: id, views: 1000, ageDays: 10 });
  const five = (prefix) => range(5).map((i) => video(prefix + i));
  const down = new Error("browse: HTTP 503");

  let storage = memoryStorage({});
  let answers = { videos: down, shorts: five("s") };
  let tab = openTab(storage, fakeTube(answers));
  let got = await tab.OBScore.baseline("UC1", false);
  await settle();
  eq(got.video.length, 0, "a failed request still answers with an empty pool");
  eq(baselines(storage).length, 0, "but the empty pool is not cached");
  answers.videos = five("v");
  got = await tab.OBScore.baseline("UC1", false);
  eq(got.video.length, 5, "the same page gets the videos once YouTube answers again");
  await settle();
  got = await openTab(storage, fakeTube({ videos: down })).OBScore.baseline("UC1", false);
  eq(got.video.length, 5, "a complete answer is cached for the next page");

  answers = { videos: five("v"), shorts: down };
  let tube = fakeTube(answers);
  tab = openTab(storage, tube);
  got = await tab.OBScore.baseline("UC1", true);
  await settle();
  eq(got.short.length, 0, "failed Shorts request: empty Shorts pool");
  eq(storage.data["bl:UC1"].short, null, "the cached videos are kept without a Shorts pool");
  answers.shorts = five("s");
  got = await tab.OBScore.baseline("UC1", true);
  eq(got.short.length, 5, "the next Short on the page asks again");
  eq(tube.calls.join(), "shorts,shorts", "without fetching the cached videos again");

  storage = memoryStorage({});
  tube = fakeTube({ videos: [], shorts: [] });
  tab = openTab(storage, tube);
  await tab.OBScore.baseline("UCempty", true);
  await settle();
  await tab.OBScore.baseline("UCempty", true);
  eq(tube.calls.length, 2, "a channel that really has no videos is cached and not asked again");
}

(async () => {
  await indexTests();
  await failureTests();
  console.log(fails ? "\n" + fails + " checks failed" : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.log("ERROR: " + e.stack);
  process.exit(1);
});
