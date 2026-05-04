const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.PORT || 5173);
const ROOT = __dirname;
const SEARCH_PAGE_SIZE = 20;
const MAX_SEARCH_PAGES = 5;
const MAX_KEYWORDS = 6;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

const REQUEST_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
  "accept-language": "ko-KR,ko;q=0.9,en-US;q=0.5,en;q=0.3",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function decodeText(value = "") {
  return String(value)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\"/g, '"')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function cleanKeyword(value = "") {
  if (value === null || value === undefined) return "";

  return decodeText(value)
    .replace(/[^\w가-힣\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function extractPlaceId(url) {
  return (
    url.match(/(?:entry\/place|place)\/(\d{5,})/)?.[1] ||
    url.match(/[?&]placeId=(\d{5,})/)?.[1] ||
    ""
  );
}

function extractPlacePath(url) {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get("placePath") || "";
  } catch {
    return "";
  }
}

function extractPlaceFields(html, title) {
  const name =
    decodeText(html.match(/"name"\s*:\s*"([^"]+)"/)?.[1] || "") ||
    decodeText(html.match(/"businessName"\s*:\s*"([^"]+)"/)?.[1] || "");
  const category = decodeText(html.match(/"category"\s*:\s*"([^"]+)"/)?.[1] || "");
  const address = decodeText(
    html.match(/"roadAddress"\s*:\s*"([^"]+)"/)?.[1] ||
      html.match(/"address"\s*:\s*"([^"]+)"/)?.[1] ||
      "",
  );
  const pageTitle = decodeText(title).replace(/\s*:\s*?ㅼ씠踰?s*$/, "");

  return {
    title: pageTitle && pageTitle !== "?ㅼ씠踰??뚮젅?댁뒪" ? pageTitle : "",
    name,
    category,
    address,
  };
}

function keywordParts(address = "") {
  const parts = cleanKeyword(address).split(/\s+/).filter(Boolean);
  return {
    city: parts[0] || "",
    district: parts[1] || "",
    neighborhood: parts[2] || "",
  };
}

function extractKeywords(url, html, title) {
  const parsed = new URL(url);
  const fields = extractPlaceFields(html, title);
  const area = keywordParts(fields.address);
  const placePath = extractPlacePath(url).replace("/", " ");

  return unique([
    cleanKeyword(parsed.searchParams.get("title")),
    cleanKeyword(parsed.searchParams.get("searchText")),
    cleanKeyword(placePath),
    cleanKeyword(fields.name || fields.title),
    cleanKeyword(fields.category),
    cleanKeyword(area.district && fields.category ? `${area.district} ${fields.category}` : ""),
    cleanKeyword(area.neighborhood && fields.category ? `${area.neighborhood} ${fields.category}` : ""),
    cleanKeyword(fields.name && fields.category ? `${fields.name} ${fields.category}` : ""),
  ]).filter((value) => value.length > 1);
}

function normalizeKeywordInput(value) {
  const values = Array.isArray(value) ? value : String(value || "").split(/[\n,]/);
  return unique(values.map(cleanKeyword)).slice(0, MAX_KEYWORDS);
}

async function resolveUrl(inputUrl) {
  let currentUrl = inputUrl;
  const hops = [];

  for (let i = 0; i < 5; i += 1) {
    const response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: REQUEST_HEADERS,
    });

    hops.push({ url: currentUrl, status: response.status });
    const location = response.headers.get("location");
    if (!location || response.status < 300 || response.status >= 400) {
      return { resolvedUrl: currentUrl, status: response.status, hops };
    }

    currentUrl = new URL(location, currentUrl).href;
  }

  return { resolvedUrl: currentUrl, status: 0, hops };
}

async function fetchPlacePage(placeId, resolvedUrl) {
  if (!placeId) {
    return {
      status: "?뚮젅?댁뒪 ID ?놁쓬",
      html: "",
      title: "",
      fields: {},
      collectable: {},
      isRateLimited: false,
    };
  }

  const pageUrl = `https://pcmap.place.naver.com/place/${placeId}/home`;
  const response = await fetch(pageUrl, {
    headers: {
      ...REQUEST_HEADERS,
      referer: resolvedUrl,
    },
  });
  const html = await response.text();
  const title = html.match(/<title[^>]*>(.*?)<\/title>/i)?.[1]?.trim() || "";
  const limited = response.status === 429 || html.includes("Too Many Requests") || html.includes("?댁슜???쒗븳");
  const fields = extractPlaceFields(html, title);

  return {
    status: limited ? `?묎렐 ?쒗븳(${response.status})` : `?묐떟 ${response.status}`,
    html,
    title,
    fields,
    isRateLimited: limited,
    collectable: {
      id: true,
      title: Boolean(fields.title || fields.name),
      category: Boolean(fields.category) || /"category"|업종|카테고리/.test(html),
      reviews: /visitorReview|방문자리뷰|리뷰/.test(html),
      photos: /photo|사진|이미지/.test(html),
      booking: /booking|예약|톡톡|문의/.test(html),
      businessHours: /businessHours|영업시간|휴무/.test(html),
    },
  };
}

function extractStreamingPayloads(html) {
  const marker = "window.__RQ_STREAMING_STATE__.push(";
  const payloads = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = html.indexOf(marker, cursor);
    if (start < 0) break;

    const jsonStart = start + marker.length;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = jsonStart; i < html.length; i++) {
      const char = html[i];
      if (inString) {
        if (char === "\\") escaped = !escaped;
        else if (char === '"' && !escaped) inString = false;
        else escaped = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") {
        depth--;
        if (depth === 0) {
          payloads.push(html.slice(jsonStart, i + 1));
          cursor = i + 1;
          break;
        }
      }
    }
    if (cursor <= start) cursor = jsonStart;
  }
  return payloads;
}

function collectSearchItems(value, items = []) {
  if (!value || typeof value !== "object") return items;

  if (
    value.id &&
    value.name &&
    (value.category || value.address || value.roadAddress)
  ) {
    items.push({
      id: String(value.id),
      name: decodeText(value.name),
      category: decodeText(value.category || ""),
      address: decodeText(value.roadAddress || value.address || ""),
    });
  }

  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      collectSearchItems(child, items);
    }
  }
  return items;
}

function parseSearchPage(html) {
  const items = [];
  let totalCount = null;

  const payloads = extractStreamingPayloads(html);

  for (const fragment of payloads) {
    try {
      const payload = JSON.parse(fragment);
      if (payload?.queries) {
        for (const q of payload.queries) {
          const data = q?.state?.data;
          if (data?.totalCount !== undefined) {
            totalCount = data.totalCount;
          }
          if (data?.items) {
            collectSearchItems(data, items);
          }
        }
      }
    } catch (e) {
      // Ignore fragments that fail to parse.
    }
  }

  // Remove duplicate place IDs.
  const seen = new Set();
  const uniqueItems = items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });

  return {
    totalCount,
    items: uniqueItems,
  };
}

async function fetchSearchPage(keyword, page) {
  const searchUrl = new URL("https://m.map.naver.com/search2/search.naver");
  searchUrl.searchParams.set("query", keyword);
  searchUrl.searchParams.set("sm", "hty");
  searchUrl.searchParams.set("style", "v5");
  searchUrl.searchParams.set("page", String(page));
  searchUrl.searchParams.set("displayCount", String(SEARCH_PAGE_SIZE));

  const response = await fetch(searchUrl, { headers: REQUEST_HEADERS });
  const html = await response.text();
  console.log(`[DEBUG] ${keyword} page=${page} | html length=${html.length}`);
  if (page === 1) {
    fs.writeFileSync(`debug_search_${encodeURIComponent(keyword)}.html`, html, "utf8");
  }

  return {
    status: response.status,
    url: searchUrl.href,
    ...parseSearchPage(html),
  };
}

async function findPlaceRank({ keyword, placeId, placeName }) {
  const normalizedName = cleanKeyword(placeName).replace(/\s+/g, "");
  let checkedCount = 0;
  let totalCount = null;
  let status = 0;
  let firstPageUrl = "";
  const preview = [];

  for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
    const result = await fetchSearchPage(keyword, page);
    status = result.status;
    totalCount ??= result.totalCount;
    firstPageUrl ||= result.url;

    if (page === 1) {
      preview.push(...result.items.slice(0, 5));
    }

    const index = result.items.findIndex((item) => {
      const sameId = placeId && item.id === String(placeId);
      const sameName = !placeId && normalizedName && cleanKeyword(item.name).replace(/\s+/g, "") === normalizedName;
      return sameId || sameName;
    });

    if (index >= 0) {
      return {
        keyword,
        found: true,
        rank: checkedCount + index + 1,
        page,
        checkedCount: checkedCount + result.items.length,
        totalCount,
        status,
        searchUrl: firstPageUrl,
        matched: result.items[index],
        preview,
      };
    }

    checkedCount += result.items.length;
    if (result.items.length === 0) break;
  }

  return {
    keyword,
    found: false,
    rank: null,
    page: null,
    checkedCount,
    totalCount,
    status,
    searchUrl: firstPageUrl,
    matched: null,
    preview,
  };
}

async function collectRankings({ keywords, placeId, placeName }) {
  const rankings = [];

  for (const keyword of keywords.slice(0, MAX_KEYWORDS)) {
    try {
      rankings.push(await findPlaceRank({ keyword, placeId, placeName }));
    } catch (error) {
      rankings.push({
        keyword,
        found: false,
        rank: null,
        page: null,
        checkedCount: 0,
        totalCount: null,
        status: 0,
        searchUrl: "",
        matched: null,
        preview: [],
        error: error.message,
      });
    }
  }

  return rankings;
}

async function analyze(inputUrl, keywordInput) {
  const { resolvedUrl, status, hops } = await resolveUrl(inputUrl);
  const parsed = new URL(resolvedUrl);
  const placeId = extractPlaceId(resolvedUrl);
  const page = await fetchPlacePage(placeId, resolvedUrl);
  const inferredKeywords = extractKeywords(resolvedUrl, page.html, page.title);
  const requestedKeywords = normalizeKeywordInput(keywordInput);
  const keywords = requestedKeywords.length ? requestedKeywords : inferredKeywords.slice(0, MAX_KEYWORDS);
  const placeName = page.fields.name || page.fields.title || "";
  const rankings =
    placeId && keywords.length
      ? await collectRankings({ keywords, placeId, placeName })
      : [];

  return {
    inputUrl,
    resolvedUrl,
    host: parsed.hostname.replace(/^www\./, ""),
    placeId,
    placePath: extractPlacePath(resolvedUrl),
    status: `由щ떎?대젆???댁꽍 ?꾨즺(${status})`,
    pageFetchStatus: page.status,
    isShortLink: new URL(inputUrl).hostname.replace(/^www\./, "") === "naver.me",
    isRateLimited: page.isRateLimited,
    hops,
    keywords,
    inferredKeywords,
    rankings,
    searchDepth: {
      maxPages: MAX_SEARCH_PAGES,
      pageSize: SEARCH_PAGE_SIZE,
      maxRankChecked: MAX_SEARCH_PAGES * SEARCH_PAGE_SIZE,
    },
    placeName,
    category: page.fields.category || "",
    address: page.fields.address || "",
    collectable: {
      id: Boolean(placeId),
      title: false,
      category: false,
      reviews: false,
      photos: false,
      booking: false,
      businessHours: false,
      ...page.collectable,
    },
    serverNote:
      "?섏쭛 ?쒖꽌: 怨듭쑀 留곹겕 由щ떎?대젆???댁꽍 -> placeId 異붿텧 -> ?뚮젅?댁뒪 ?곸꽭 ?뺣낫 ?뺤씤 -> ?ㅼ썙?쒕퀎 ?ㅼ씠踰?吏??寃??寃곌낵 ?쒖쐞 ?뺤씤",
  };
}

function serveStatic(req, res) {
  const requestPath = req.url === "/" ? "/index.html" : decodeURIComponent(req.url.split("?")[0]);
  const safePath = path.normalize(requestPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(ROOT, safePath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const type = MIME_TYPES[path.extname(filePath)] || "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/analyze") {
      const body = await readBody(req);
      const { url, keywords } = JSON.parse(body || "{}");
      if (!url) {
        sendJson(res, 400, { error: "url is required" });
        return;
      }

      sendJson(res, 200, await analyze(url, keywords));
      return;
    }

    serveStatic(req, res);
  } catch (error) {
    sendJson(res, 500, {
      error: "analysis failed",
      message: error.message,
    });
  }
});

server.listen(PORT, () => {
  console.log(`Place Audit running at http://localhost:${PORT}`);
});
