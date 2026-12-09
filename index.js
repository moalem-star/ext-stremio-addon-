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
  version: "1.0.3",
  name: "EXT.to",
  description: "Search EXT.to torrents through Trackarr",
  resources: ["stream"],
  types: ["movie"],
  idPrefixes: ["tt"],
  catalogs: []
};

const builder = new addonBuilder(manifest);

async function getMovieTitle(imdbId) {
  const url = `https://v3-cinemeta.strem.io/meta/movie/${encodeURIComponent(imdbId)}.json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Cinemeta returned HTTP ${response.status}`);

  const data = await response.json();
  const title = data?.meta?.name;
  if (!title) throw new Error("Movie title was not found in Cinemeta");
  return title;
}

async function searchExtTo(title) {
  if (!TRACKARR_URL || !TRACKARR_API_KEY) {
    throw new Error("TRACKARR_URL or TRACKARR_API_KEY is missing");
  }

  const base = TRACKARR_URL.endsWith("/") ? TRACKARR_URL : `${TRACKARR_URL}/`;
  const url = new URL("ext-to/api", base);
  url.searchParams.set("t", "search");
  url.searchParams.set("q", title);
  url.searchParams.set("apikey", TRACKARR_API_KEY);
  url.searchParams.set("limit", "30");

  const response = await fetch(url, {
    headers: { Accept: "application/rss+xml, application/xml, text/xml" },
    signal: AbortSignal.timeout(60000)
  });

  if (!response.ok) throw new Error(`Trackarr returned HTTP ${response.status}`);

  const xml = await response.text();
  const parsed = parser.parse(xml);

  if (parsed.error) {
    throw new Error(parsed.error["@_description"] || "Trackarr reported an error");
  }

  const rawItems = parsed.rss?.channel?.item;
  if (!rawItems) return [];
  return Array.isArray(rawItems) ? rawItems : [rawItems];
}

// Trackarr resolves EXT.to's signed magnet lazily through its /download URL.
// Follow that endpoint manually and read the magnet URI from the Location header.
async function resolveInfoHash(item) {
  const downloadUrl = String(
    item.link || item.enclosure?.["@_url"] || ""
  ).trim();

  if (!downloadUrl) return null;

  const response = await fetch(downloadUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(45000)
  });

  const location = response.headers.get("location") || "";
  if (!location.startsWith("magnet:?")) {
    console.error("Trackarr did not return a magnet redirect:", response.status);
    return null;
  }

  const match = location.match(/[?&]xt=urn:btih:([a-zA-Z0-9]{32,40})(?:&|$)/i);
  if (!match) {
    console.error("Magnet redirect did not contain a supported BitTorrent hash");
    return null;
  }

  const hash = match[1];
  if (!/^(?:[a-fA-F0-9]{40}|[a-zA-Z2-7]{32})$/.test(hash)) return null;
  return hash.toLowerCase();
}

builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== "movie" || !/^tt\d+$/.test(id)) return { streams: [] };

  try {
    const title = await getMovieTitle(id);
    console.log(`Searching EXT.to for: ${title} (${id})`);

    const items = await searchExtTo(title);
    console.log(`Trackarr returned ${items.length} torrent results`);

    const candidates = items.slice(0, 10);
    const resolved = await Promise.all(
      candidates.map(async (item) => {
        try {
          const infoHash = await resolveInfoHash(item);
          return infoHash ? { item, infoHash } : null;
        } catch (error) {
          console.error("Could not resolve torrent:", error.message);
          return null;
        }
      })
    );

    const streams = resolved.filter(Boolean).map(({ item, infoHash }) => {
      const releaseTitle = String(item.title || title).trim();
      const sizeBytes = Number(item.size || 0);
      const attrs = item["torznab:attr"];
      const attrList = Array.isArray(attrs) ? attrs : attrs ? [attrs] : [];
      const attrMap = {};
      for (const attr of attrList) {
        if (attr?.["@_name"]) attrMap[attr["@_name"]] = String(attr["@_value"] ?? "");
      }

      const seeders = attrMap.seeders || "unknown";
      const size = sizeBytes > 0
        ? `Size: ${(sizeBytes / 1024 ** 3).toFixed(2)} GB`
        : null;

      return {
        infoHash,
        name: "EXT.to",
        title: [releaseTitle, `Seeders: ${seeders}`, size].filter(Boolean).join("\n"),
        behaviorHints: { bingeGroup: "extto" }
      };
    });

    console.log(`Returning ${streams.length} playable torrent sources to Stremio`);
    return { streams };
  } catch (error) {
    console.error("EXT.to addon error:", error.message);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });
console.log(`EXT.to Stremio addon listening on port ${PORT}`);
