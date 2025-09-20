// server.js
// Node >= 18

const express = require("express");
const path = require("path");
const fs = require("fs").promises;
const QRCode = require("qrcode");
const { randomUUID } = require("crypto");
require("dotenv").config();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ===== Boot ID (changes on every server start) =====
const BOOT_ID = randomUUID();

const url = "https://www.freecharge.in/thv/listv3?fcAppType=MSITE";
const targetHost = "www.freecharge.in";
const cookiesFile = path.join(__dirname, "cookies.txt");

// -------- ENV --------
const PORT = Number(process.env.port || 3000); // lowercase 'port'
const DEFAULT_UPI = process.env.UPI || "magicals@slc";
const DEFAULT_NAME = process.env.Name || "Magical Developer";
const FETCH_PER_SECONDS = Math.max(1, Number(process.env.FETCH_PER_SECONDS || 5));
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes

// -------- Session Store (in-memory) --------
/** @type {Record<string, { amount:number, comment:string, upiLink:string, createdAt:number, expiresAt:number, status:'PENDING'|'SUCCESS'|'FAILED'|'EXPIRED'|'CANCELLED', lastCheck?:number, foundTxn?:any, timer?:NodeJS.Timeout }>} */
const sessions = Object.create(null);

// ---------- cookie helpers ----------
function domainMatches(host, cookieDomain, includeSubdomains) {
  const cd = cookieDomain.startsWith(".") ? cookieDomain.slice(1) : cookieDomain;
  if (host === cd) return true;
  if (includeSubdomains) return host.length > cd.length && host.endsWith("." + cd);
  return false;
}
function buildCookieHeaderFromNetscape(cookies, host) {
  return cookies
    .filter(c => domainMatches(host, c.domain, c.includeSubdomains))
    .filter(c => c.expires === 0 || c.expires > Math.floor(Date.now() / 1000))
    .map(c => `${c.name}=${c.value}`)
    .join("; ");
}
async function readNetscapeCookies(filePath) {
  const txt = await fs.readFile(filePath, "utf8");
  const lines = txt.split(/\r?\n/);
  const cookies = [];
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [domain, includeSubdomainsStr, path, secureStr, expiresStr, name, value] = parts;
    cookies.push({
      domain,
      includeSubdomains: includeSubdomainsStr.toUpperCase() === "TRUE",
      path,
      secure: secureStr.toUpperCase() === "TRUE",
      expires: Number(expiresStr) || 0,
      name,
      value
    });
  }
  return cookies;
}
async function buildHeaders() {
  const allCookies = await readNetscapeCookies(cookiesFile);
  const cookieHeader = buildCookieHeaderFromNetscape(allCookies, targetHost);
  return {
    "Host": targetHost,
    "Connection": "keep-alive",
    "sec-ch-ua-platform": "\"Windows\"",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "csrfRequestIdentifier": "",
    "Content-Type": "application/json",
    "sec-ch-ua": "\"Chromium\";v=\"130\", \"Google Chrome\";v=\"130\", \"Not?A_Brand\";v=\"99\"",
    "sec-ch-ua-mobile": "?0",
    "Origin": "https://www.freecharge.in",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    "Referer": "https://www.freecharge.in/",
    "Accept-Language": "en-US,en;q=0.9",
    "Cookie": cookieHeader
  };
}

// ---------- freecharge fetch & parse ----------
function getAllSectionDetails(t) {
  const meta = t?.billerInfo?.billerMetaData;
  const rows = [];
  if (Array.isArray(meta)) {
    for (let i = 0; i < meta.length; i++) {
      const sd = meta[i]?.sectionDetails;
      if (Array.isArray(sd)) {
        for (const r of sd) rows.push({ index: i, name: r?.name, value: r?.value });
      }
    }
  }
  return rows;
}
function sectionValue(rows, ...names) {
  for (const n of names) {
    const found = rows.find(r => String(r?.name) === n);
    if (found && found.value != null && String(found.value).trim() !== "") return String(found.value).trim();
  }
  return undefined;
}
async function fetchTransactions() {
  const headers = await buildHeaders();
  const reqBody = {
    userImsId: "",
    isAndroid: false,
    fromDate: null,
    toDate: null,
    paymentStatus: "",
    paymentDirection: "",
    paymentAccountType: ""
  };
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(reqBody) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const payload = await res.json();
  return payload?.data?.globalTransactions ?? [];
}

function findByComment(globalTxns, comment) {
  for (const t of globalTxns) {
    const rows = getAllSectionDetails(t);
    const commentVal = sectionValue(rows, "Comments", "Remark", "Remarks", "Note");
    if (commentVal === comment) return { txn: t, rows };
  }
  return null;
}

// --------- utils ----------
function cryptoRandomId() {
  return Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

// --------- Boot endpoint ----------
app.get("/api/boot", (req, res) => {
  res.json({ bootId: BOOT_ID });
});

// --------- API: create session ----------
app.post("/api/session", async (req, res) => {
  try {
    const { amount, upi, name } = req.body || {};
    const amt = Number(amount);
    if (!amt || amt <= 0) return res.status(400).json({ error: "Invalid amount" });

    const useUpi = String(upi || DEFAULT_UPI);
    const useName = String(name || DEFAULT_NAME);

    const comment = [...cryptoRandomId()].slice(0, 10).join("");
    const params = new URLSearchParams({ pa: useUpi, pn: useName, am: String(amt), tn: comment, cu: "INR" });
    const upiLink = `upi://pay?${params.toString()}`;
    const qr = await QRCode.toDataURL(upiLink, { errorCorrectionLevel: "M", margin: 1, scale: 6 });

    const sessionId = cryptoRandomId();
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_MS;

    const pollIntervalMs = FETCH_PER_SECONDS * 1000;
    const session = { amount: amt, comment, upiLink, createdAt: now, expiresAt, status: "PENDING" };
    sessions[sessionId] = session;

    session.timer = setInterval(async () => {
      try {
        const s = sessions[sessionId];
        if (!s) return;
        const now = Date.now();
        if (now >= s.expiresAt) {
          s.status = "EXPIRED";
          clearInterval(s.timer);
          delete s.timer;
          return;
        }
        s.lastCheck = now;

        const txns = await fetchTransactions();
        const found = findByComment(txns, s.comment);
        if (found) {
          const stat = found.txn?.txnDetails?.status;
          const amt = Number(found.txn?.txnDetails?.amount);
          s.foundTxn = found.txn;

          if (stat === "SUCCESS" && amt === s.amount) {
            s.status = "SUCCESS";
            clearInterval(s.timer);
            delete s.timer;
          } else if (stat === "SUCCESS" && amt !== s.amount) {
            s.status = "FAILED"; // amount mismatch
            clearInterval(s.timer);
            delete s.timer;
          }
        }
      } catch (e) { /* swallow transient errors */ }
    }, pollIntervalMs);

    setTimeout(() => {
      const s = sessions[sessionId];
      if (!s) return;
      if (s.status === "PENDING") s.status = "EXPIRED";
      if (s.timer) { clearInterval(s.timer); delete s.timer; }
    }, SESSION_TTL_MS + 1000);

    return res.json({
      bootId: BOOT_ID,                  // <— include boot id
      sessionId,
      amount: amt,
      comment,
      upiLink,
      qrDataUrl: qr,
      pollEverySeconds: FETCH_PER_SECONDS,
      expiresAt
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create session" });
  }
});

// --------- API: status ----------
app.get("/api/status/:sessionId", (req, res) => {
  const s = sessions[req.params.sessionId];
  if (!s) return res.status(404).json({ error: "Session not found (server likely restarted)" });

  const now = Date.now();
  const remainingMs = Math.max(0, s.expiresAt - now);

  let details = null;
  if (s.foundTxn) {
    const rows = getAllSectionDetails(s.foundTxn);
    const utr = sectionValue(rows, "UPI Transaction ID") || null;
    let payerName = s.foundTxn?.txnDetails?.title || "";
    if (payerName.toLowerCase().startsWith("from ")) payerName = payerName.slice(5);
    details = {
      utr,
      payerName: payerName || null,
      payerVpa: s.foundTxn?.txnDetails?.subtitle || null,
      amount: s.foundTxn?.txnDetails?.amount ?? s.amount,
      timestamp: s.foundTxn?.txnDetails?.timestamp || null
    };
  }

  res.json({ status: s.status, remainingMs, lastCheck: s.lastCheck || null, details });
});

// --------- API: cancel ----------
app.post("/api/cancel/:sessionId", (req, res) => {
  const id = req.params.sessionId;
  const s = sessions[id];
  if (!s) return res.status(404).json({ error: "Session not found" });
  if (s.timer) { clearInterval(s.timer); delete s.timer; }
  s.status = "CANCELLED";
  return res.json({ ok: true, status: s.status });
});

// --------- static page ----------
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// --------- start ----------
app.listen(PORT, () => {
  console.log(`Dynamic UPI gateway running on http://localhost:${PORT}`);
});
