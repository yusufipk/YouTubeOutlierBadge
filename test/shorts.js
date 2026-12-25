/* Offline checks for scoring Shorts, from YouTube's answer to the score: a
 * stubbed fetch answers in the shapes the Shorts tab has used, storage.local is
 * in memory. No network needed. */
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const dir = path.join(__dirname, "..", "src");
const CHANNEL = "UC" + "a".repeat(22);

let fails = 0;
function eq(actual, expected, label) {
  const ok = actual === expected;
  if (!ok) fails++;
  console.log((ok ? "ok   " : "FAIL ") + label + "  -> " + actual + (ok ? "" : " (expected " + expected + ")"));
}

/* Where the view count of a Short has been: a field of its own until December
 * 2026, a metadata row since then. */
const oldPlace = (views) => ({ secondaryText: { content: views } });
const newPlace = (...texts) => ({ secondRow: { metadataParts: texts.map((content) => ({ text: { content } })) } });

const id = (n) => "short-" + String(n).padStart(5, "0");   /* 11 characters, with a dash */
const short = (n, place) => ({
  shortsLockupViewModel: {
    entityId: "shorts-shelf-item-" + id(n),
    overlayMetadata: { primaryText: { content: "Short " + n }, ...place }
  }
});
const shortsTab = (items) => ({
  tabs: [{ tabRenderer: { title: "Shorts", selected: true, content: items } }]
});

/* One page: `items` is what the Shorts tab answers, `data` what is stored. */
function openPage(items, data = {}) {
  let requests = 0;
  const box = {
    console,
    document: { querySelectorAll: () => [] },
    fetch: async () => {
      requests++;
      const body = JSON.stringify(shortsTab(items));
      return { ok: true, text: async () => body, json: async () => JSON.parse(body) };
    },
    browser: { storage: { local: {
      async get(keys) {
        const out = {};
        for (const k of keys === null ? Object.keys(data) : [].concat(keys)) if (k in data) out[k] = data[k];
        return out;
      },
      async set(obj) { Object.assign(data, obj); },
      async remove(keys) { for (const k of [].concat(keys)) delete data[k]; }
    } } }
  };
  vm.createContext(box);
  for (const f of ["parse.js", "innertube.js", "store.js", "score.js"]) {
    vm.runInContext(fs.readFileSync(path.join(dir, f), "utf8"), box, { filename: f });
  }
  return { box, requests: () => requests };
}

async function viewsOf(place) {
  const items = await openPage([short(1, place)]).box.OBTube.channelTab(CHANNEL, "shorts", 30);
  return items[0].views;
}

(async () => {
  console.log("--- view count of a Short ---");
  eq(await viewsOf(newPlace("2.1K views")), 2100, "in the metadata row");
  eq(await viewsOf(oldPlace("2.1K views")), 2100, "in the old field");
  eq(await viewsOf(newPlace("3 days ago", "1.4M views")), 1400000, "an age next to it is not read as views");
  eq(await viewsOf(newPlace("3 days ago")), null, "an age alone gives no views");
  eq(await viewsOf(newPlace("No views")), null, "no views yet");
  eq(await viewsOf({}), null, "neither place filled");

  console.log("\n--- score of a Short ---");
  const tab = [10, 20, 30, 40, 50].map((k, n) => short(n, newPlace(k + "K views")));
  let page = openPage(tab);
  let blob = await page.box.OBScore.baseline(CHANNEL, true);
  eq(blob.short.length, 5, "all Shorts of the tab are in the pool");
  let result = page.box.OBScore.score(id(4), 50000, true, blob);
  eq(result.median, 25000, "median of the other four");
  eq(result.score, 2, "score 50K / 25K");

  console.log("\n--- pools saved empty before the fix ---");
  const video = [1, 2, 3].map((n) => ({ id: "v" + n, views: 1000, age: 10, title: "" }));
  page = openPage(tab, {
    ["bl:" + CHANNEL]: { v: 2, fetchedAt: Date.now(), size: 30, video, short: [] }
  });
  blob = await page.box.OBScore.baseline(CHANNEL, true);
  eq(blob.short.length, 5, "an empty pool from the previous version is asked again");
  const asked = page.requests();
  await page.box.OBScore.baseline(CHANNEL, true);
  eq(page.requests(), asked, "and then comes from the cache");

  console.log(fails ? "\n" + fails + " checks failed" : "\nall passed");
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.log("ERROR: " + e.stack);
  process.exit(1);
});
