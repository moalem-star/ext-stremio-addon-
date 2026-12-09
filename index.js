
const { addonBuilder, serveHTTP } = require("stremio-addon-sdk");
const { XMLParser } = require("fast-xml-parser");

const PORT = process.env.PORT || 7000;
const TRACKARR_URL = process.env.TRACKARR_URL;
const TRACKARR_API_KEY = process.env.TRACKARR_API_KEY;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_"
});

const manifest = {
  id: "org.extto.stremio",
  version: "1.0.0",
  name: "EXT.to",
  description: "Search EXT.to torrent results",
  resources: ["stream"],
  types: ["movie"],
  idPrefixes: ["tt"]
};

const builder = new addonBuilder(manifest);

async function getMovieTitle(imdbId) {
  const url =
    `https://v3-cinemeta.strem.io/meta/movie/${imdbId}.json`;

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error("Could not retrieve movie metadata");
  }

  const data = await response.json();

  if (!data.meta || !data.meta.name) {
    throw new Error("Movie title not found");
  }

  return data.meta.name;
}

async function searchExtTo(title) {
  if (!TRACKARR_URL || !TRACKARR_API_KEY) {
    throw new Error("Trackarr environment variables are missing");
  }

  const url = new URL(
    "/ext-to/api",
    TRACKARR_URL
  );

  url.searchParams.set("t", "search");
  url.searchParams.set("q", title);
  url.searchParams.set("apikey", TRACKARR_API_KEY);

  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Trackarr returned ${response.status}`);
  }

  const xml = await response.text();
  const data = parser.parse(xml);

  if (data.error) {
    throw new Error(data.error["@_description"] || "Trackarr search failed");
  }

  const items = data.rss?.channel?.item || [];

  return Array.isArray(items) ? items : [items];
}

async function resolveMagnet(downloadUrl) {
  const response = await fetch(downloadUrl, {
    redirect: "manual"
  });

  const location = response.headers.get("location");

  if (!location || !location.startsWith("magnet:?")) {
    throw new Error("No valid magnet link returned");
  }

  const magnet = new URL(location);
  const xt = magnet.searchParams.get("xt") || "";
  const match = xt.match(/urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/);

  if (!match) {
    throw new Error("Invalid torrent info hash");
  }

  return match[1];
}

builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== "movie" || !id.startsWith("tt")) {
    return { streams: [] };
  }

  try {
    const title = await getMovieTitle(id);
    const items = await searchExtTo(title);

    const streams = [];

    for (const item of items.slice(0, 20)) {
      const downloadUrl = item.link;

      if (!downloadUrl) continue;

      const size = Number(item.size || 0);
      const attrs = item["torznab:attr"];
      const attrList = Array.isArray(attrs) ? attrs : [attrs];

      const getAttr = (name) => {
        const found = attrList.find(
          (attr) => attr && attr["@_name"] === name
        );
        return found ? found["@_value"] : "0";
      };

      const seeds = getAttr("seeders");

      try {
        const infoHash = await resolveMagnet(downloadUrl);

        streams.push({
          infoHash,
          title:
            `${item.title || "EXT.to"}\n` +
            `Seeders: ${seeds} | Size: ${
              size ? (size / 1024 / 1024 / 1024).toFixed(2) + " GB" : "Unknown"
            }`,
          behaviorHints: {
            bingeGroup: "extto"
          }
        });
      } catch (error) {
        console.error("Could not resolve result:", error.message);
      }
    }

    return { streams };
  } catch (error) {
    console.error("EXT.to addon error:", error);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });

console.log(`EXT.to Stremio addon running on port ${PORT}`);
