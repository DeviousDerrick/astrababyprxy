const express = require("express");
const fetch = require("node-fetch");
const cheerio = require("cheerio");
const cors = require("cors");
const path = require("path");
const zlib = require("zlib");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.static(path.join(__dirname, "public")));

// ─── Helpers ─────────────────────────────────────────────────────────────────

function encodeTarget(url) {
  return Buffer.from(url).toString("base64url");
}

function decodeTarget(encoded) {
  try {
    return Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    return null;
  }
}

function resolveURL(base, relative) {
  try {
    return new URL(relative, base).href;
  } catch {
    return relative;
  }
}

function rewriteURL(targetURL, proxyBase) {
  if (!targetURL || targetURL.startsWith("data:") || targetURL.startsWith("blob:") || targetURL.startsWith("javascript:")) {
    return targetURL;
  }
  const encoded = encodeTarget(targetURL);
  return `${proxyBase}/proxy/${encoded}`;
}

function rewriteHTML(html, baseURL, proxyBase) {
  const $ = cheerio.load(html, { decodeEntities: false });

  const rewrite = (el, attr) => {
    const val = $(el).attr(attr);
    if (!val) return;
    const abs = resolveURL(baseURL, val);
    $(el).attr(attr, rewriteURL(abs, proxyBase));
  };

  $("a[href]").each((_, el) => rewrite(el, "href"));
  $("link[href]").each((_, el) => rewrite(el, "href"));
  $("script[src]").each((_, el) => rewrite(el, "src"));
  $("img[src]").each((_, el) => rewrite(el, "src"));
  $("img[srcset]").each((_, el) => {
    const srcset = $(el).attr("srcset");
    if (srcset) {
      const rewritten = srcset.split(",").map(entry => {
        const parts = entry.trim().split(/\s+/);
        if (parts[0]) parts[0] = rewriteURL(resolveURL(baseURL, parts[0]), proxyBase);
        return parts.join(" ");
      }).join(", ");
      $(el).attr("srcset", rewritten);
    }
  });
  $("source[src]").each((_, el) => rewrite(el, "src"));
  $("source[srcset]").each((_, el) => rewrite(el, "srcset"));
  $("form[action]").each((_, el) => rewrite(el, "action"));
  $("iframe[src]").each((_, el) => rewrite(el, "src"));
  $("video[src]").each((_, el) => rewrite(el, "src"));
  $("audio[src]").each((_, el) => rewrite(el, "src"));

  // Inject base-URL script so relative JS fetches are intercepted by SW
  $("head").prepend(`
<script>
window.__ASTRABABY_BASE__ = ${JSON.stringify(baseURL)};
window.__ASTRABABY_PROXY__ = ${JSON.stringify(proxyBase)};
</script>`);

  return $.html();
}

function rewriteCSS(css, baseURL, proxyBase) {
  return css.replace(/url\(['"]?(.+?)['"]?\)/g, (match, url) => {
    if (url.startsWith("data:") || url.startsWith("blob:")) return match;
    const abs = resolveURL(baseURL, url);
    return `url('${rewriteURL(abs, proxyBase)}')`;
  });
}

// ─── Main proxy route ─────────────────────────────────────────────────────────

app.get("/proxy/:encoded(*)", async (req, res) => {
  const targetURL = decodeTarget(req.params.encoded);
  if (!targetURL || !targetURL.startsWith("http")) {
    return res.status(400).send("Invalid proxy target.");
  }

  const proxyBase = `${req.protocol}://${req.get("host")}`;

  try {
    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      "Accept": req.headers["accept"] || "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "gzip, deflate, br",
      "Connection": "keep-alive",
    };

    // Forward relevant headers
    ["range", "if-none-match", "if-modified-since"].forEach(h => {
      if (req.headers[h]) headers[h] = req.headers[h];
    });

    const upstream = await fetch(targetURL, {
      headers,
      redirect: "follow",
      compress: true,
      size: 0, // no size limit
      timeout: 30000,
    });

    const contentType = upstream.headers.get("content-type") || "";

    // Forward status
    res.status(upstream.status);

    // Forward safe headers
    const forwardHeaders = [
      "content-type", "cache-control", "expires", "last-modified",
      "etag", "content-length", "accept-ranges",
    ];
    forwardHeaders.forEach(h => {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    res.removeHeader("content-security-policy");
    res.removeHeader("x-frame-options");
    res.setHeader("Access-Control-Allow-Origin", "*");

    // ── HTML: rewrite links ──
    if (contentType.includes("text/html")) {
      const body = await upstream.text();
      const rewritten = rewriteHTML(body, targetURL, proxyBase);
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.removeHeader("content-length");
      return res.send(rewritten);
    }

    // ── CSS: rewrite asset URLs ──
    if (contentType.includes("text/css")) {
      const body = await upstream.text();
      const rewritten = rewriteCSS(body, targetURL, proxyBase);
      res.setHeader("content-type", "text/css; charset=utf-8");
      res.removeHeader("content-length");
      return res.send(rewritten);
    }

    // ── Everything else: stream it ──
    upstream.body.pipe(res);

  } catch (err) {
    console.error("[AstraBaby] Fetch error:", err.message);
    res.status(502).send(`
      <html><body style="font-family:sans-serif;padding:2rem;background:#0a0a0f;color:#fff">
        <h2>⚡ AstraBaby — Connection Failed</h2>
        <p>Could not reach: <code>${targetURL}</code></p>
        <p>${err.message}</p>
        <a href="/" style="color:#7df9ff">← Go back</a>
      </body></html>
    `);
  }
});

// ─── Navigate shortcut ────────────────────────────────────────────────────────
app.get("/go", (req, res) => {
  let url = req.query.url || "";
  if (!url) return res.redirect("/");
  if (!url.startsWith("http://") && !url.startsWith("https://")) url = "https://" + url;
  const encoded = encodeTarget(url);
  res.redirect(`/proxy/${encoded}`);
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🌌 AstraBaby Prxy running → http://localhost:${PORT}`);
});
