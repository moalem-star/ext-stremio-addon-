"use strict";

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
  version: "1.0.5",
  name: "EXT.to",
  description: "Search EXT.to torrents through Trackarr",
  resources: ["stream"],
  types: ["movie"],
  idPrefixes: ["tt"],
  catalogs: []
};

const builder = new addonBuilder(manifest);

async function getMovieTitle(imdbId) {
  const url = "https://v3-cinemeta.strem.io/meta/movie/" + encodeURIComponent(imdbId) + ".json";
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("Cinemeta HTTP " + response.status);

  const data = await response.json();
  const title = data && data.meta && data.meta.name;
  if (!title) throw new Error("Cinemeta did not return a title for " + imdbId);
  return title;
}

async function searchExtTo(title) {
  if (!TRACKARR_URL || !TRACKARR_API_KEY) {
    throw new Error("Missing TRACKARR_URL or TRACKARR_API_KEY");
  }

  const base = TRACKARR_URL.endsWith("/") ? TRACKARR_URL : TRACKARR_URL + "/";
  const url = new URL("ext-to/api", base);
  url.searchParams.set("t", "search");
  url.searchParams.set("q", title);
  url.searchParams.set("apikey", TRACKARR_API_KEY);

  const response = await fetch(url.toString(), {
    headers: { Accept: "application/xml, application/rss+xml, text/xml" },
    signal: AbortSignal.timeout(90000)
  });

  const xml = await response.text();
  if (!response.ok) {
    throw new Error("Trackarr HTTP " + response.status + ": " + xml.slice(0, 200));
  }

  const parsed = parser.parse(xml);
  if (parsed.error) {
    const message = parsed.error["@_description"] || "Trackarr XML error";
    throw new Error(message);
  }

  const rawItems = parsed.rss && parsed.rss.channel && parsed.rss.channel.item;
  if (!rawItems) return [];
  return Array.isArray(rawItems) ? rawItems : [rawItems];
}

function base32ToHex(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of value.toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) return null;
    bits += index.toString(2).padStart(5, "0");
  }

  let hex = "";
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    hex += parseInt(bits.slice(i, i + 8), 2).toString(16).padStart(2, "0");
  }
  return hex.length === 40 ? hex : null;
}

function extractInfoHash(magnet) {
  if (typeof magnet !== "string" || magnet.indexOf("magnet:?") !== 0) return null;

  let params;
  try {
    params = new URL(magnet).searchParams;
  } catch (_) {
    return null;
  }

  const xt = params.getAll("xt").find(function (value) {
    return /^urn:btih:/i.test(value);
  });
  if (!xt) return null;

  const hash = xt.replace(/^urn:btih:/i, "");
  if (/^[a-f0-9]{40}$/i.test(hash)) return hash.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(hash)) return base32ToHex(hash);
  return null;
}

function getDownloadUrl(item) {
  const link = typeof item.link === "string" ? item.link : "";
  const enclosure = item.enclosure && typeof item.enclosure === "object"
    ? item.enclosure["@_url"]
    : "";
  const value = String(link || enclosure || "").trim();
  if (!value) return null;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch (_) {
    return null;
  }
}

async function resolveInfoHash(item) {
  const downloadUrl = getDownloadUrl(item);
  if (!downloadUrl) {
    console.error("Torrent row has no HTTP download link");
    return null;
  }

  const response = await fetch(downloadUrl, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(60000)
  });

  const location = response.headers.get("location") || "";
  const hashFromRedirect = extractInfoHash(location);
  if (hashFromRedirect) return hashFromRedirect;

  if (response.status === 200) {
    const body = await response.text();
    const match = body.match(/magnet:\?[^\s"'<>]+/i);
    if (match) return extractInfoHash(match[0]);
  }

  console.error("Magnet resolution failed; HTTP " + response.status +
    "; redirect location present: " + Boolean(location));
  return null;
}

builder.defineStreamHandler(async function (_args) {
  const type = _args.type;
  const id = _args.id;

  if (type !== "movie" || typeof id !== "string" || !/^tt\d+$/.test(id)) {
    return { streams: [] };
  }

  try {
    const title = await getMovieTitle(id);
    console.log("EXT.to search started: " + title + " [" + id + "]");

    const items = await searchExtTo(title);
    console.log("Trackarr returned " + items.length + " torrent rows");

    const candidates = items.slice(0, 20);
    const resolved = await Promise.all(candidates.map(async function (item) {
      try {
        const infoHash = await resolveInfoHash(item);
        return infoHash ? { item: item, infoHash: infoHash } : null;
      } catch (error) {
        console.error("Magnet resolution error: " + error.message);
        return null;
      }
    }));

    const streams = [];
    for (const result of resolved) {
      if (!result) continue;

      const item = result.item;
      const attrsRaw = item["torznab:attr"];
      const attrs = Array.isArray(attrsRaw) ? attrsRaw : (attrsRaw ? [attrsRaw] : []);
      const attrMap = {};

      for (const attr of attrs) {
        if (attr && attr["@_name"]) {
          attrMap[attr["@_name"]] = String(attr["@_value"] || "");
        }
      }

      const titleText = String(item.title || title).trim();
      const sizeBytes = Number(item.size || attrMap.size || 0);
      const sizeText = Number.isFinite(sizeBytes) && sizeBytes > 0
        ? "Size: " + (sizeBytes / (1024 ** 3)).toFixed(2) + " GB"
        : null;
      const seedersText = attrMap.seeders ? "Seeders: " + attrMap.seeders : null;

      streams.push({
        infoHash: result.infoHash,
        name: "EXT.to",
        title: [titleText, seedersText, sizeText].filter(Boolean).join("\n"),
        behaviorHints: { bingeGroup: "extto" }
      });
    }

    console.log("EXT.to addon returning " + streams.length + " valid torrent streams");
    return { streams: streams };
  } catch (error) {
    console.error("EXT.to addon request failed:", error.stack || error.message);
    return { streams: [] };
  }
});

serveHTTP(builder.getInterface(), { port: PORT });
console.log("EXT.to Stremio addon listening on port " + PORT);
