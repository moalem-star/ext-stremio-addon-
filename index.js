const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");
const { XMLParser } = require("fast-xml-parser");

const PORT = Number(process.env.PORT || 7000);
const TRACKARR_URL = process.env.TRACKARR_URL;
const TRACKARR_API_KEY = process.env.TRACKARR_API_KEY;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: true,
  trimValues: true
});

const manifest = {
  id: "org.extto.stremio",
  version: "1.0.2",
  name: "EXT.to",
  description: "Search EXT.to results through a Trackarr Torznab endpoint",
  resources: ["stream"],
  types: ["movie"],
  idPrefixes: ["tt"],
  catalogs: []
};

const builder = new addonBuilder(manifest);

function getTorznabAttributes(item) {
  const raw = item["torznab:attr"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const result = {};

  for (const attr of list) {
    if (attr && attr["@_name"]) {
      result[attr["@_name"]] = String(attr["@_value"] ?? "");
    }
  }

  return result;
}

async function getMovieTitle(imdbId) {
  const url = `https://v3-cinemeta.strem.io/meta/movie/${encodeURIComponent(imdbId)}.json`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Cinemeta returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const title = data?.meta?.name;

  if (!title) {
    throw new Error("Movie title was not found in Cinemeta");
  }

  return title;
}

async function searchExtTo(title) {
  if (!TRACKARR_URL || !TRACKARR_API_KEY) {
    throw new Error("Set TRACKARR_URL and TRACKARR_API_KEY in the hosting environment");
  }

  const base = TRACKARR_URL.endsWith("/") ? TRACKARR_URL : `${TRACKARR_URL}/`;
  const url = new URL("ext-to/api", base);
  url.searchParams.set("t", "search");
  url.searchParams.set("q", title);
  url.searchParams.set("apikey", TRACKARR_API_KEY);

  const response = await fetch(url, {
    headers: { Accept: "application/rss+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(45000)
  });

  if (!response.ok) {
    throw new Error(`Trackarr returned HTTP ${response.status}`);
  }

  const xml = await response.text();
  const parsed = parser.parse(xml);

  if (parsed.error) {
    const description = parsed.error["@_description"] || "Trackarr reported an error";
    throw new Error(description);
  }

  const rawItems = parsed.rss?.channel?.item;
  if (!rawItems) return [];
  return Array.isArray(rawItems) ? rawItems : [rawItems];
}

builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== "movie" || !/^tt\\d+$/.test(id)) {
    return { streams: [] };
  }

  try {
    const title = await getMovieTitle(id);
    const items = await searchExtTo(title);
    const streams = [];

    for (const item of items.slice(0, 30)) {
      const attrs = getTorznabAttributes(item);
      const infoHash = String(attrs.infohash || "").trim();
      if (!/^(?:[a-fA-F0-9]{40}|[a-zA-Z2-7]{32})$/.test(infoHash)) {
        continue;
      }

      const releaseTitle = String(item.title || title).trim();
      const sizeBytes = Number(attrs.size || item.size || 0);
      const seeders = attrs.seeders || "unknown";
      const peers = attrs.peers || "";

      const details = [
        `Seeders: ${seeders}`,
        sizeBytes > 0
          ? `Size: ${(sizeBytes / 1024 ** 3).toFixed(2)} GB`
          : null,
        peers ? `Peers: ${peers}` : null
      ].filter(Boolean).join(" | ");

      streams.push({
        infoHash: infoHash.toLowerCase(),
        name: "EXT.to",
        title: `${releaseTitle}\\n${details}`,
        behaviorHints: {
          bingeGroup: "extto"
        }
      });
    }

    return { streams };
  } catch (error) {
    console.error("EXT.to addon error:", error.message);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });

console.log(`EXT.to Stremio addon listening on port ${PORT}`);
