import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

const MONTHS = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

const UNDERLYINGS = [
  { prefix: "ETH_USDC", step: 0.1, decimals: 1, maxPerOrder: 10 },
  { prefix: "BTC_USDC", step: 0.01, decimals: 2, maxPerOrder: 0.3 },
];

const ORDER_DELAY_MS = 1500;
const REQUEST_TIMEOUT_MS = 15000;

function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) {
    return resolve(homedir(), filePath.slice(2));
  }
  return resolve(filePath);
}

function stripTrailingSlash(url) {
  return url.replace(/\/+$/, "");
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function formatQtyClean(num) {
  return String(Number(num.toFixed(8)));
}

function isCryptoOptionSymbol(symbol) {
  return typeof symbol === "string" && (symbol.startsWith("BTC_USDC-") || symbol.startsWith("ETH_USDC-"));
}

function parseDeribitSymbol(symbol) {
  if (typeof symbol !== "string") return null;
  const parts = symbol.split("-");
  if (parts.length < 4) return null;
  const [underlying, dateToken, strikeToken, optType] = parts;
  const match = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(dateToken);
  if (!match) return null;

  const day = Number(match[1]);
  const monthIdx = MONTHS[match[2]];
  const year = 2000 + Number(match[3]);
  const strike = Number(strikeToken);

  if (monthIdx === undefined || !Number.isInteger(day) || day < 1 || day > 31) return null;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  if (optType !== "C" && optType !== "P") return null;

  const expiryMs = Date.UTC(year, monthIdx, day, 8, 0, 0, 0);
  return { underlying, dateToken, expiryMs, strike, optType };
}

function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t);
  const y = 1 - poly * Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

function calcSpreadPenalty(bid, ask) {
  if (!Number.isFinite(ask) || ask <= 0) return 0;
  const safeBid = Number.isFinite(bid) && bid > 0 ? bid : 0;
  const spread = Math.max(0, ask - safeBid);
  const mid = (safeBid + ask) / 2;
  if (mid > 0 && spread > 0.05 * mid) {
    return 0.1 * spread;
  }
  return 0;
}

function loadState(statePath) {
  const fallbackSeq = Math.floor(Date.now() / 1000);
  if (!existsSync(statePath)) {
    return { seq: fallbackSeq, usOption: null };
  }
  try {
    const raw = readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    const seq = Number.isSafeInteger(parsed?.seq) && parsed.seq >= 0 ? parsed.seq : fallbackSeq;
    const usOption =
      parsed?.usOption &&
      typeof parsed.usOption.symbol === "string" &&
      typeof parsed.usOption.day === "string"
        ? { symbol: parsed.usOption.symbol, day: parsed.usOption.day }
        : null;
    return { seq, usOption };
  } catch (err) {
    console.warn(`[${new Date().toISOString()}] warn: failed to read state (${err.message}), resetting seq`);
    return { seq: fallbackSeq, usOption: null };
  }
}

function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function appendOrderLog(ordersLogPath, record) {
  mkdirSync(dirname(ordersLogPath), { recursive: true });
  appendFileSync(ordersLogPath, JSON.stringify(record) + "\n", "utf8");
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function fetchPredictedJson(baseUrl, apiKey, path) {
  const url = `${baseUrl}${path}`;
  const res = await fetchJson(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const snippet = (res.text || "").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`GET ${path} failed: HTTP ${res.status}${snippet ? ` (${snippet})` : ""}`);
  }
  return res.data;
}

function buildConfig() {
  const apiKey = (process.env.CT_API_KEY ?? "").trim();
  const raceCommit8 = (process.env.RACE_COMMIT8 ?? "").trim();

  if (!apiKey) {
    throw new Error("CT_API_KEY is required");
  }
  if (!/^[0-9a-fA-F]{8}$/.test(raceCommit8)) {
    throw new Error("RACE_COMMIT8 must be an 8-character hex string");
  }

  const predictedApiUrl = stripTrailingSlash(process.env.PREDICTED_API_URL || "https://api.predicted.gg");
  const deribitApiUrl = stripTrailingSlash(
    process.env.DERIBIT_API_URL || "https://www.deribit.com/api/v2/public"
  );

  const rawPoll = Number(process.env.POLL_INTERVAL_SEC ?? 120);
  const pollIntervalSec = Number.isFinite(rawPoll) ? Math.max(20, rawPoll) : 120;

  const statePath = expandHome(
    process.env.STATE_PATH || "~/.hana/moneyhunter/predictedbot-options-state.json"
  );
  const ordersLogPath = expandHome(
    process.env.ORDERS_LOG || "~/.hana/moneyhunter/predictedbot-options-orders.jsonl"
  );
  const once = process.env.ONCE === "1";

  return {
    apiKey,
    raceCommit8,
    predictedApiUrl,
    deribitApiUrl,
    pollIntervalSec,
    statePath,
    ordersLogPath,
    once,
  };
}

async function placeOptionOrder(ctx, { symbol, side, qty }) {
  ctx.state.seq += 1;
  saveState(ctx.config.statePath, ctx.state);

  const clientOrderId = `mf1.${ctx.config.raceCommit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "option",
    side,
    type: "market",
    qty: String(qty),
    time_in_force: "day",
  };

  let responseCode = 0;
  let data = null;
  let ok = false;
  let statusText = "error";

  try {
    const res = await fetchJson(`${ctx.config.predictedApiUrl}/v1/orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    responseCode = res.status;
    data = res.data;
    ok = res.ok && data?.order?.status !== "rejected";
    statusText = data?.order?.status ?? (res.ok ? "accepted" : "rejected");

    if (!ok) {
      const msg = String(data?.message || data?.error || res.text || "").replace(/\s+/g, " ").trim().slice(0, 200);
      console.warn(
        `[${new Date().toISOString()}] order rejected: ${side} ${qty} ${symbol} HTTP ${responseCode} ${msg}`
      );
    }
  } catch (err) {
    console.warn(
      `[${new Date().toISOString()}] order request error: ${side} ${qty} ${symbol} (${err.message})`
    );
  }

  appendOrderLog(ctx.config.ordersLogPath, {
    ts: new Date().toISOString(),
    cycle_order_id: clientOrderId,
    symbol,
    side,
    qty: String(qty),
    status: statusText,
    order_id: data?.order?.id ?? data?.receipt?.order_id ?? null,
    response_code: responseCode,
  });

  ctx.ordersPlaced += 1;
  await sleep(ORDER_DELAY_MS);
  return { ok, responseCode, data, clientOrderId };
}

async function fetchDeribitBook(deribitApiUrl) {
  const url = `${deribitApiUrl}/get_book_summary_by_currency?currency=USDC&kind=option`;
  const res = await fetchJson(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Deribit book fetch failed: HTTP ${res.status}`);
  }
  const list = Array.isArray(res.data?.result) ? res.data.result : [];
  const book = new Map();
  for (const item of list) {
    if (!isCryptoOptionSymbol(item?.instrument_name)) continue;
    book.set(item.instrument_name, {
      instrument_name: item.instrument_name,
      bid_price: item.bid_price == null ? 0 : Number(item.bid_price),
      ask_price: item.ask_price == null ? 0 : Number(item.ask_price),
      mark_iv: item.mark_iv == null ? 0 : Number(item.mark_iv),
      underlying_price: item.underlying_price == null ? 0 : Number(item.underlying_price),
    });
  }
  return book;
}

async function manageCryptoShortPositions(ctx, positions, bookBySymbol) {
  const closedSymbols = new Set();

  for (const pos of positions) {
    const symbol = pos?.symbol;
    if (!isCryptoOptionSymbol(symbol)) continue;
    const qty = Number(pos.qty ?? 0);
    if (!Number.isFinite(qty) || qty >= 0) continue;

    const quote = bookBySymbol.get(symbol);
    if (!quote || !Number.isFinite(quote.ask_price) || quote.ask_price <= 0) continue;

    const penalty = calcSpreadPenalty(quote.bid_price, quote.ask_price);
    const cost = quote.ask_price + penalty;
    const avgCost = Number(pos.avg_cost ?? 0);
    if (!Number.isFinite(avgCost) || avgCost <= 0) continue;

    const takeProfit = cost <= 0.4 * avgCost;
    const stopLoss = cost >= 1.8 * avgCost;
    if (!takeProfit && !stopLoss) continue;

    const res = await placeOptionOrder(ctx, {
      symbol,
      side: "buy",
      qty: formatQtyClean(Math.abs(qty)),
    });
    if (res.ok) {
      closedSymbols.add(symbol);
    }
  }

  return closedSymbols;
}

function selectStrangleForUnderlying(underlyingCfg, bookBySymbol, nowMs) {
  const expiryBuckets = new Map();

  for (const [symbol, quote] of bookBySymbol.entries()) {
    if (!symbol.startsWith(`${underlyingCfg.prefix}-`)) continue;
    const parsed = parseDeribitSymbol(symbol);
    if (!parsed) continue;

    const hoursLeft = (parsed.expiryMs - nowMs) / 3600000;
    if (hoursLeft < 8 || hoursLeft > 72) continue;

    let bucket = expiryBuckets.get(parsed.expiryMs);
    if (!bucket) {
      bucket = { expiryMs: parsed.expiryMs, hoursLeft, items: [] };
      expiryBuckets.set(parsed.expiryMs, bucket);
    }
    bucket.items.push({ symbol, quote, parsed });
  }

  if (expiryBuckets.size === 0) return null;

  const orderedBuckets = [...expiryBuckets.values()].sort((a, b) => a.expiryMs - b.expiryMs);
  for (const bucket of orderedBuckets) {
    const candidate = buildStrangleFromBucket(bucket);
    if (candidate) return candidate;
  }
  return null;
}

function buildStrangleFromBucket(bucket) {
  const T = bucket.hoursLeft / 8760;
  if (!Number.isFinite(T) || T <= 0) return null;

  let bestCall = null;
  let bestCallDist = Infinity;
  let bestPut = null;
  let bestPutDist = Infinity;

  for (const entry of bucket.items) {
    const { quote, parsed } = entry;
    const bid = quote.bid_price;
    const ask = quote.ask_price;
    const iv = quote.mark_iv / 100;
    const S = quote.underlying_price;
    const K = parsed.strike;

    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask < bid) continue;
    const mid = (bid + ask) / 2;
    if (mid <= 0 || ask - bid > 0.08 * mid) continue;
    if (!Number.isFinite(iv) || iv <= 0 || !Number.isFinite(S) || S <= 0) continue;

    const sqrtT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + 0.5 * iv * iv * T) / (iv * sqrtT);
    if (!Number.isFinite(d1)) continue;

    if (parsed.optType === "C") {
      const delta = normCdf(d1);
      if (delta >= 0.05 && delta <= 0.22) {
        const dist = Math.abs(delta - 0.15);
        if (dist < bestCallDist) {
          bestCallDist = dist;
          bestCall = { ...entry, delta, bid, ask, mid, S };
        }
      }
    } else if (parsed.optType === "P") {
      const delta = normCdf(d1) - 1;
      if (delta >= -0.22 && delta <= -0.05) {
        const dist = Math.abs(delta - -0.15);
        if (dist < bestPutDist) {
          bestPutDist = dist;
          bestPut = { ...entry, delta, bid, ask, mid, S };
        }
      }
    }
  }

  if (!bestCall || !bestPut) return null;

  const callPenalty = calcSpreadPenalty(bestCall.bid, bestCall.ask);
  const putPenalty = calcSpreadPenalty(bestPut.bid, bestPut.ask);
  const totalCredit = bestCall.bid - callPenalty + (bestPut.bid - putPenalty);
  const spotS = bestCall.S;
  const unitMargin = 0.29 * spotS;

  if (!Number.isFinite(totalCredit) || !Number.isFinite(unitMargin) || unitMargin <= 0) return null;
  if (totalCredit < 0.015 * unitMargin) return null;

  return { call: bestCall, put: bestPut, totalCredit, unitMargin, spotS };
}

async function enterCryptoStrangles(ctx, equity, positions, bookBySymbol, closedSymbols, nowMs) {
  if (!Number.isFinite(equity) || equity <= 0) return;

  for (const u of UNDERLYINGS) {
    // Simplified live-short guard permitted by spec: skip underlying if a short option with >=2h left exists
    const hasLiveShort = positions.some((pos) => {
      const symbol = pos?.symbol;
      if (typeof symbol !== "string" || closedSymbols.has(symbol)) return false;
      if (!symbol.startsWith(`${u.prefix}-`)) return false;
      const qty = Number(pos.qty ?? 0);
      if (!Number.isFinite(qty) || qty >= 0) return false;
      const parsed = parseDeribitSymbol(symbol);
      return parsed !== null && (parsed.expiryMs - nowMs) / 3600000 >= 2;
    });
    if (hasLiveShort) continue;

    const strangle = selectStrangleForUnderlying(u, bookBySymbol, nowMs);
    if (!strangle) continue;

    const targetMargin = 0.15 * equity;
    const totalTicks = Math.floor(targetMargin / strangle.unitMargin / u.step);
    const notionalCapTicks = Math.floor((0.2 * equity) / strangle.spotS / u.step);
    const hardCapTicks = Math.round(u.maxPerOrder / u.step);
    const capTicks = Math.min(notionalCapTicks, hardCapTicks);

    if (totalTicks <= 0 || capTicks <= 0) continue;

    let remainingTicks = totalTicks;
    while (remainingTicks > 0) {
      const chunkTicks = Math.min(remainingTicks, capTicks);
      const qtyStr = (chunkTicks * u.step).toFixed(u.decimals);
      await placeOptionOrder(ctx, { symbol: strangle.call.symbol, side: "sell", qty: qtyStr });
      await placeOptionOrder(ctx, { symbol: strangle.put.symbol, side: "sell", qty: qtyStr });
      remainingTicks -= chunkTicks;
    }
  }
}

async function fetchSpySpot(predictedApiUrl, apiKey) {
  const res = await fetchPredictedJson(predictedApiUrl, apiKey, "/v1/assets/stock/spy/prices?window=1d");
  const points = Array.isArray(res) ? res : res?.points ?? res?.prices ?? res?.data ?? res?.bars ?? [];
  if (!Array.isArray(points) || points.length === 0) return null;
  const last = points[points.length - 1];
  const price = Number(last?.price ?? last?.close ?? last?.c);
  return Number.isFinite(price) && price > 0 ? price : null;
}

async function fetchSpyOptionInstruments(predictedApiUrl, apiKey) {
  const all = [];
  let cursor = null;
  const seenCursors = new Set();

  for (let page = 0; page < 50; page += 1) {
    const qs = new URLSearchParams({
      asset_class: "option",
      underlying: "SPY",
      limit: "500",
    });
    if (cursor) qs.set("cursor", String(cursor));

    const res = await fetchPredictedJson(predictedApiUrl, apiKey, `/v1/instruments?${qs.toString()}`);
    const items = Array.isArray(res) ? res : res?.instruments ?? res?.data ?? res?.items ?? [];
    all.push(...items);

    const hasMore = Boolean(res?.has_more);
    const nextCursor = res?.next_cursor ?? res?.cursor ?? null;
    if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return all;
}

async function manageUsOption(ctx, positions, now) {
  const today = now.toISOString().slice(0, 10);
  const utcDay = now.getUTCDay();
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();

  // Exit open US option positions at/after 20:30 UTC or on cost <= 0.5 * avg_cost
  for (const pos of positions) {
    if (pos?.asset_class !== "option") continue;
    const symbol = pos?.symbol;
    if (typeof symbol !== "string" || isCryptoOptionSymbol(symbol)) continue;

    const qty = Number(pos.qty ?? 0);
    if (!Number.isFinite(qty) || qty <= 0) continue;

    const avgCost = Number(pos.avg_cost ?? 0);
    const currentCost = Number(pos.current_price ?? pos.mark_price ?? pos.bid_price ?? pos.ask_price ?? pos.price);
    const takeProfit =
      Number.isFinite(currentCost) &&
      currentCost > 0 &&
      Number.isFinite(avgCost) &&
      avgCost > 0 &&
      currentCost <= 0.5 * avgCost;

    if (utcMinutes >= 20 * 60 + 30 || takeProfit) {
      await placeOptionOrder(ctx, {
        symbol,
        side: "sell",
        qty: formatQtyClean(Math.abs(qty)),
      });
    }
  }

  // Entry test: weekday 14:35..20:30 UTC, at most once per UTC day
  const isWeekday = utcDay >= 1 && utcDay <= 5;
  const inWindow = utcMinutes >= 14 * 60 + 35 && utcMinutes < 20 * 60 + 30;
  if (!isWeekday || !inWindow) return;
  if (ctx.state.usOption?.day === today) return;

  const spyPrice = await fetchSpySpot(ctx.config.predictedApiUrl, ctx.config.apiKey);
  if (!spyPrice) return;

  const instruments = await fetchSpyOptionInstruments(ctx.config.predictedApiUrl, ctx.config.apiKey);
  const minStrike = spyPrice * 1.025;
  const maxStrike = spyPrice * 1.045;

  const candidates = instruments
    .filter((inst) => {
      if (inst?.tradable !== true) return false;
      const exp = String(inst.expiration ?? "").slice(0, 10);
      if (exp !== today) return false;
      if (String(inst.option_type ?? "").toLowerCase() !== "call") return false;
      const strike = Number(inst.strike_price ?? inst.strike);
      return Number.isFinite(strike) && strike >= minStrike && strike <= maxStrike;
    })
    .sort(
      (a, b) =>
        Number(a.strike_price ?? a.strike) - Number(b.strike_price ?? b.strike)
    )
    .slice(0, 3);

  for (const inst of candidates) {
    const res = await placeOptionOrder(ctx, {
      symbol: inst.symbol,
      side: "buy",
      qty: "1",
    });
    if (res.ok) {
      ctx.state.usOption = { symbol: inst.symbol, day: today };
      saveState(ctx.config.statePath, ctx.state);
      break;
    }
  }
}

async function runCycle(config, state) {
  const ctx = {
    config,
    state,
    ordersPlaced: 0,
  };

  let equityDisplay = "na";
  let positionsCount = 0;
  let note = "ok";

  try {
    const [account, posRes] = await Promise.all([
      fetchPredictedJson(config.predictedApiUrl, config.apiKey, "/v1/account"),
      fetchPredictedJson(config.predictedApiUrl, config.apiKey, "/v1/positions"),
    ]);

    const equity = Number(account?.equity ?? account?.portfolio_value ?? account?.cash ?? 0);
    equityDisplay = Number.isFinite(equity) ? equity.toFixed(2) : "na";

    const positions = Array.isArray(posRes) ? posRes : posRes?.items ?? posRes?.positions ?? posRes?.data ?? [];
    positionsCount = positions.length;

    const bookBySymbol = await fetchDeribitBook(config.deribitApiUrl);
    const now = new Date();
    const nowMs = now.getTime();

    const closedSymbols = await manageCryptoShortPositions(ctx, positions, bookBySymbol);
    await enterCryptoStrangles(ctx, equity, positions, bookBySymbol, closedSymbols, nowMs);
    await manageUsOption(ctx, positions, now);
  } catch (err) {
    note = `error: ${err.message}`;
    console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
  }

  console.log(
    `[${new Date().toISOString()}] cycle equity=${equityDisplay} positions=${positionsCount} orders_placed=${ctx.ordersPlaced} note=${note}`
  );
}

async function main() {
  let config;
  try {
    config = buildConfig();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] config error: ${err.message}`);
    process.exit(process.env.ONCE === "1" ? 0 : 1);
  }

  const state = loadState(config.statePath);

  if (config.once) {
    await runCycle(config, state);
    process.exit(0);
  }

  let running = true;
  const stop = () => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (running) {
    await runCycle(config, state);
    if (!running) break;
    await sleep(config.pollIntervalSec * 1000);
  }
}

main().catch((err) => {
  console.error(`[${new Date().toISOString()}] fatal: ${err.message}`);
  process.exit(process.env.ONCE === "1" ? 0 : 1);
});
