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
  version: "1.0.7",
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

  const startedAt = Date.now();
  console.log("Trackarr search request: " + url.origin + url.pathname + "?t=search&q=" + encodeURIComponent(title));
  let response;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: "application/xml, application/rss+xml, text/xml" },
      signal: AbortSignal.timeout(240000)
    });
  } catch (error) {
    console.error("Trackarr search connection failed after " + Math.round((Date.now() - startedAt) / 1000) + "s: " + error.message);
    throw error;
  }

  const xml = await response.text();
  console.log("Trackarr search response: HTTP " + response.status + " after " + Math.round((Date.now() - startedAt) / 1000) + "s (" + xml.length + " bytes)");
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
  // Trackarr's RSS link is a convenience URL. Rebuild the download request
  // from its torrent ID + original detail-page URL so the resolver receives
  // the exact inputs used by EXT.to's Get Magnet action.
  const link = typeof item.link === "string" ? item.link : "";
  const enclosure = item.enclosure && typeof item.enclosure === "object"
    ? item.enclosure["@_url"]
    : "";
  const value = String(link || enclosure || "").trim();

  try {
    const source = value ? new URL(value) : null;
    const id = source && source.searchParams.get("id");
    const detailUrl = String(item.guid || item.comments || "").trim();
    if (id && TRACKARR_URL && detailUrl) {
      const endpoint = new URL("ext-to/download", TRACKARR_URL.endsWith("/")
        ? TRACKARR_URL
        : TRACKARR_URL + "/");
      endpoint.protocol = "https:";
      endpoint.searchParams.set("apikey", TRACKARR_API_KEY);
      endpoint.searchParams.set("id", id);
      endpoint.searchParams.set("url", detailUrl);
      return endpoint.toString();
    }

    if (!source || (source.protocol !== "https:" && source.protocol !== "http:")) return null;
    if (source.host === new URL(TRACKARR_URL).host && source.protocol === "http:") {
      source.protocol = "https:";
    }
    return source.toString();
  } catch (error) {
    console.error("Could not build Trackarr Get Magnet URL: " + error.message);
    return null;
  }
}

function getReleaseDetails(filename) {
  const upper = String(filename || "").toUpperCase();
  const tags = [];
  const quality = upper.match(/(?:2160P|4K|UHD|1080P|720P|480P)/);
  if (quality) tags.push(/2160P|4K|UHD/.test(quality[0]) ? "4K UHD" : quality[0]);

  const source = ["REMUX", "BLURAY", "BLU-RAY", "WEB-DL", "WEBDL", "WEBRIP", "HDTV", "DVDRIP"]
    .find(function (tag) { return upper.includes(tag); });
  if (source) tags.push(source.replace("BLURAY", "BluRay").replace("BLU-RAY", "BluRay"));

  if (upper.includes("IMAX")) tags.push("IMAX");
  if (upper.includes("HDR10+")) tags.push("HDR10+");
  else if (upper.includes("HDR")) tags.push("HDR");
  if (upper.includes("DOLBY VISION") || upper.includes("DV")) tags.push("Dolby Vision");

  const technical = [];
  ["AV1", "X265", "H265", "HEVC", "X264", "H264", "AVC", "DTS-HD", "DTS", "TRUEHD", "ATMOS", "AAC"]
    .forEach(function (tag) {
      if (upper.includes(tag) && !technical.includes(tag)) technical.push(tag);
    });

  return {
    heading: tags.length ? tags.join(" • ") : "EXT.to result",
    technical: technical.join(" • ")
  };
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "";
  return value >= 1024 ** 3
    ? (value / (1024 ** 3)).toFixed(2) + " GB"
    : (value / (1024 ** 2)).toFixed(0) + " MB";
}

async function resolveInfoHash(item) {
  const downloadUrl = getDownloadUrl(item);
  if (!downloadUrl) {
    console.error("Torrent row has no HTTP download link");
    return null;
  }

  let current;
  try {
    current = new URL(downloadUrl);
    const trackarrHost = new URL(TRACKARR_URL).host;
    // Render terminates TLS at its proxy. Trackarr may construct its own
    // download URL with http:// unless Express trusts the proxy.
    if (current.host === trackarrHost && current.protocol === "http:") {
      current.protocol = "https:";
    }
  } catch (error) {
    console.error("Invalid Trackarr download URL: " + error.message);
    return null;
  }

  for (let hop = 0; hop < 6; hop++) {
    const response = await fetch(current.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/xml, text/xml, */*" },
      signal: AbortSignal.timeout(60000)
    });

    const location = response.headers.get("location") || "";
    if (location) {
      let magnetLocation = location.trim();
      try {
        if (/%3A|%3F/i.test(magnetLocation)) magnetLocation = decodeURIComponent(magnetLocation);
      } catch (_) {}
      if (/^magnet:\?/i.test(magnetLocation)) {
        const hash = extractInfoHash(magnetLocation);
        if (hash) {
          console.log("Trackarr Get Magnet succeeded for: " + String(item.title || "torrent").slice(0, 100));
          return hash;
        }
        console.error("Trackarr returned a magnet URL without a valid BTIH hash");
        return null;
      }

      let next;
      try {
        next = new URL(location, current);
      } catch (_) {
        next = null;
      }

      if (next && (next.protocol === "http:" || next.protocol === "https:")) {
        // Follow Render's HTTP -> HTTPS redirect, then Trackarr's magnet redirect.
        if (next.host === new URL(TRACKARR_URL).host && next.protocol === "http:") {
          next.protocol = "https:";
        }
        current = next;
        continue;
      }
    }

    const body = await response.text().catch(() => "");
    let bodyMagnet = body.match(/magnet:\?[^\s"'<>]+/i);
    if (!bodyMagnet) {
      try {
        const json = JSON.parse(body);
        if (typeof json.url === "string" && /^magnet:\?/i.test(json.url)) {
          bodyMagnet = [json.url];
        }
      } catch (_) {}
    }
    if (bodyMagnet) {
      const hash = extractInfoHash(bodyMagnet[0]);
      if (hash) {
        console.log("Trackarr Get Magnet succeeded from response body for: " + String(item.title || "torrent").slice(0, 100));
        return hash;
      }
    }

    const errorMatch = body.match(/<error\b[^>]*description="([^"]*)"/i);
    console.error(
      "Magnet resolution failed; HTTP " + response.status +
      "; URL " + current.origin + current.pathname +
      "; redirect: " + Boolean(location) +
      (errorMatch ? "; Trackarr: " + errorMatch[1] : "") +
      (body && !errorMatch ? "; response: " + body.slice(0, 240) : "")
    );
    return null;
  }

  console.error("Magnet resolution stopped after too many redirects");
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

    const candidates = items
      .slice()
      .sort(function (a, b) {
        const getSeeds = function (item) {
          const raw = item["torznab:attr"];
          const attrs = Array.isArray(raw) ? raw : (raw ? [raw] : []);
          const seed = attrs.find(function (attr) { return attr && attr["@_name"] === "seeders"; });
          return Number(seed && seed["@_value"] || 0);
        };
        return getSeeds(b) - getSeeds(a);
      })
      .slice(0, 20);

    // Trackarr uses one persistent browser page per host. A small worker
    // pool avoids flooding its serialized Cloudflare/browser session.
    const resolved = new Array(candidates.length);
    let nextCandidate = 0;
    async function resolveWorker() {
      while (true) {
        const index = nextCandidate++;
        if (index >= candidates.length) return;
        const item = candidates[index];
        try {
          const infoHash = await resolveInfoHash(item);
          resolved[index] = infoHash ? { item: item, infoHash: infoHash } : null;
        } catch (error) {
          console.error("Magnet resolution error: " + error.message);
          resolved[index] = null;
        }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(3, candidates.length) }, resolveWorker)
    );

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

      const filename = String(item.title || title).trim();
      const details = getReleaseDetails(filename);
      const sizeBytes = Number(item.size || attrMap.size || 0);
      const seeders = Number(attrMap.seeders || 0);
      const peers = Number(attrMap.peers || 0);
      const stats = [
        sizeBytes > 0 ? "💾 " + formatBytes(sizeBytes) : null,
        "👤 " + seeders,
        peers > 0 ? "🤝 " + peers + " peers" : null,
        "EXT.to"
      ].filter(Boolean).join(" • ");

      streams.push({
        infoHash: result.infoHash,
        name: "EXT.to",
        title: [
          details.heading,
          filename,
          details.technical || null,
          stats
        ].filter(Boolean).join("\n"),
        behaviorHints: {
          bingeGroup: "extto",
          filename: filename
        }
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
