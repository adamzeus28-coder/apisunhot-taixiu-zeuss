const DEFAULT_HISTORY_URL =
  "https://julian-obtain-deleted-chair.trycloudflare.com/sunhot/api/tx/history";
const DB_KEY = "SUNHOT_TX_STATE_V1";
const DEFAULT_MAX_ITEMS = 5000;

// Bộ nhớ đệm trong Worker isolate để chạy nhanh, không tốn lượt ghi KV khi không có phiên mới
let memState = {
  loaded: false,
  rounds: [], // [{ session, result: "TAI"|"XIU", sum, dice, time }]
  evaluations: [], // [{ session, predicted: "TAI"|"XIU", actual: "TAI"|"XIU", correct: boolean }]
  lastPrediction: null, // { phien_tiep_theo, du_doan, do_tin_cay, cau_ }
  stats: {
    tong_so_phien: 0,
    dung: 0,
    sai: 0
  },
  lastUpdated: null,
  lastError: null
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    }
  });
}

async function loadState(env) {
  if (memState.loaded) return memState;

  if (env && env.ZEUSS_KV) {
    try {
      const raw = await env.ZEUSS_KV.get(DB_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.rounds)) memState.rounds = parsed.rounds;
        if (Array.isArray(parsed.evaluations)) memState.evaluations = parsed.evaluations;
        if (parsed.lastPrediction) memState.lastPrediction = parsed.lastPrediction;
        if (parsed.stats) {
          memState.stats = {
            tong_so_phien: Number(parsed.stats.tong_so_phien) || 0,
            dung: Number(parsed.stats.dung) || 0,
            sai: Number(parsed.stats.sai) || 0
          };
        }
        memState.lastUpdated = parsed.lastUpdated || null;
      }
    } catch (err) {
      memState.lastError = `KV load error: ${err.message || err}`;
    }
  }

  memState.loaded = true;
  return memState;
}

async function saveState(env, ctx) {
  if (!env || !env.ZEUSS_KV) return;
  const maxItems = Math.max(200, Number(env.MAX_HISTORY_ITEMS) || DEFAULT_MAX_ITEMS);
  const compactPayload = JSON.stringify({
    rounds: memState.rounds.slice(-maxItems),
    evaluations: memState.evaluations.slice(-maxItems),
    lastPrediction: memState.lastPrediction,
    stats: memState.stats,
    lastUpdated: memState.lastUpdated
  });

  const task = env.ZEUSS_KV.put(DB_KEY, compactPayload).catch((err) => {
    memState.lastError = `KV save error: ${err.message || err}`;
  });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
  } else {
    await task;
  }
}

function normalizeTX(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim().toUpperCase();
  if (["TAI", "TÀI", "T", "OVER", "BIG", "1"].includes(s)) return "TAI";
  if (["XIU", "XỈU", "X", "UNDER", "SMALL", "0"].includes(s)) return "XIU";
  if (s.includes("TÀI") || s === "TAI") return "TAI";
  if (s.includes("XỈU") || s === "XIU") return "XIU";
  return null;
}

function parseSessionNum(val) {
  const n = Number(String(val ?? "").replace(/[^0-9]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractRoundsFromPayload(payload) {
  const candidates = Array.isArray(payload)
    ? payload
    : payload?.data?.list ||
      payload?.data?.history ||
      payload?.data?.items ||
      payload?.data ||
      payload?.history ||
      payload?.list ||
      [];

  if (!Array.isArray(candidates)) return [];

  const parsed = [];
  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;

    const session = parseSessionNum(
      item.session ??
        item.phien ??
        item.id ??
        item.round ??
        item.ma_phien ??
        item.sid
    );
    if (!session) continue;

    let dice = [];
    if (Array.isArray(item.dice)) dice = item.dice.map(Number).filter(Number.isFinite);
    else if (Array.isArray(item.xuc_xac)) dice = item.xuc_xac.map(Number).filter(Number.isFinite);
    else if (item.d1 != null && item.d2 != null && item.d3 != null) {
      dice = [Number(item.d1), Number(item.d2), Number(item.d3)].filter(Number.isFinite);
    }

    let sum = Number(item.sum ?? item.tong ?? item.score ?? item.diem);
    if (!Number.isFinite(sum) && dice.length === 3) {
      sum = dice.reduce((a, b) => a + b, 0);
    }

    let result = normalizeTX(
      item.result ?? item.ket_qua ?? item.ketqua ?? item.kq ?? item.tx ?? item.cua
    );
    if (!result && Number.isFinite(sum)) {
      result = sum >= 11 ? "TAI" : "XIU";
    }
    if (!result) continue;

    parsed.push({
      session,
      result,
      sum: Number.isFinite(sum) ? sum : null,
      dice: dice.length === 3 ? dice : null,
      time: item.time || item.created_at || item.timestamp || new Date().toISOString()
    });
  }

  parsed.sort((a, b) => a.session - b.session);
  return parsed;
}

function describeCau(rounds) {
  if (!rounds.length) return "Chưa có dữ liệu cầu";
  const seq = rounds.slice(-12).map((r) => (r.result === "TAI" ? "T" : "X"));

  let streak = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] === seq[i - 1]) streak++;
    else break;
  }

  let altLen = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] !== seq[i - 1]) altLen++;
    else break;
  }

  const tail = seq.join("-");
  if (streak >= 3) {
    return `Cầu bệt ${streak} nhịp (${seq[seq.length - 1] === "T" ? "Tài" : "Xỉu"}) | ${tail}`;
  }
  if (altLen >= 4) {
    return `Cầu đảo 1-1 (${altLen} nhịp) | ${tail}`;
  }
  return `Cầu biến thiên (${streak} nhịp) | ${tail}`;
}

/**
 * Thuật toán tổng hợp 4 tầng:
 * 1. Markov bậc 1 (30%)
 * 2. Markov bậc 2 (25%)
 * 3. Phân tích cầu bệt / cầu đảo 1-1 ngắn hạn (25%)
 * 4. Cân bằng cửa & xu hướng tổng điểm cửa sổ 25 phiên (20%)
 */
function runCompositeAlgorithm(rounds) {
  if (!rounds.length) {
    return {
      phien_tiep_theo: null,
      du_doan: "TÀI",
      do_tin_cay: "50.0%",
      cau_: "Chưa có lịch sử phiên"
    };
  }

  const latest = rounds[rounds.length - 1];
  const nextSession = latest.session + 1;
  const seq = rounds.map((r) => r.result);
  const last1 = seq[seq.length - 1];

  let scoreTai = 0;
  let scoreXiu = 0;

  // 1. Markov bậc 1 (30%)
  let m1Tai = 0;
  let m1Xiu = 0;
  for (let i = 0; i < seq.length - 1; i++) {
    if (seq[i] === last1) {
      if (seq[i + 1] === "TAI") m1Tai++;
      else m1Xiu++;
    }
  }
  const m1Total = m1Tai + m1Xiu;
  if (m1Total > 0) {
    const pTai = m1Tai / m1Total;
    scoreTai += pTai * 30;
    scoreXiu += (1 - pTai) * 30;
  } else {
    scoreTai += 15;
    scoreXiu += 15;
  }

  // 2. Markov bậc 2 (25%)
  if (seq.length >= 3) {
    const pPrev = seq[seq.length - 2];
    let m2Tai = 0;
    let m2Xiu = 0;
    for (let i = 0; i < seq.length - 2; i++) {
      if (seq[i] === pPrev && seq[i + 1] === last1) {
        if (seq[i + 2] === "TAI") m2Tai++;
        else m2Xiu++;
      }
    }
    const m2Total = m2Tai + m2Xiu;
    if (m2Total > 0) {
      const pTai2 = m2Tai / m2Total;
      scoreTai += pTai2 * 25;
      scoreXiu += (1 - pTai2) * 25;
    } else {
      scoreTai += 12.5;
      scoreXiu += 12.5;
    }
  } else {
    scoreTai += 12.5;
    scoreXiu += 12.5;
  }

  // 3. Cầu bệt / cầu đảo 1-1 (25%)
  let streak = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] === seq[i - 1]) streak++;
    else break;
  }
  let altLen = 1;
  for (let i = seq.length - 1; i > 0; i--) {
    if (seq[i] !== seq[i - 1]) altLen++;
    else break;
  }

  if (altLen >= 4) {
    const flipSide = last1 === "TAI" ? "XIU" : "TAI";
    if (flipSide === "TAI") {
      scoreTai += 18;
      scoreXiu += 7;
    } else {
      scoreXiu += 18;
      scoreTai += 7;
    }
  } else if (streak >= 4) {
    const breakSide = last1 === "TAI" ? "XIU" : "TAI";
    if (breakSide === "TAI") {
      scoreTai += 15;
      scoreXiu += 10;
    } else {
      scoreXiu += 15;
      scoreTai += 10;
    }
  } else if (last1 === "TAI") {
    scoreTai += 15.5;
    scoreXiu += 9.5;
  } else {
    scoreXiu += 15.5;
    scoreTai += 9.5;
  }

  // 4. Cân bằng cửa & điểm trung bình 25 phiên (20%)
  const win = rounds.slice(-25);
  const taiCount = win.filter((r) => r.result === "TAI").length;
  const xiuCount = win.length - taiCount;
  const taiRatio = win.length > 0 ? taiCount / win.length : 0.5;

  let balTai = 10;
  if (taiRatio > 0.65) balTai = 6.5;
  else if (taiRatio < 0.35) balTai = 13.5;

  const sums = win.map((r) => r.sum).filter((v) => typeof v === "number");
  let sumBiasTai = 0;
  if (sums.length >= 3) {
    const recentAvg = sums.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, sums.length);
    sumBiasTai = recentAvg >= 11 ? 3.5 : recentAvg <= 10 ? -3.5 : 0;
  }

  const p4Tai = Math.min(20, Math.max(0, balTai + sumBiasTai));
  scoreTai += p4Tai;
  scoreXiu += 20 - p4Tai;

  const totalScore = scoreTai + scoreXiu || 100;
  const du_doan = scoreTai >= scoreXiu ? "TÀI" : "XỈU";
  const margin = Math.abs(scoreTai - scoreXiu) / totalScore;
  const rawConf = 52 + Math.min(34.5, margin * 115 + (xiuCount === 0 || taiCount === 0 ? 3 : 0));

  return {
    phien_tiep_theo: nextSession,
    du_doan,
    do_tin_cay: `${rawConf.toFixed(1)}%`,
    cau_: describeCau(rounds)
  };
}

async function syncHistoryAndEvaluate(env, ctx) {
  await loadState(env);
  const upstreamUrl = (env && env.SUNHOT_HISTORY_URL) || DEFAULT_HISTORY_URL;
  const maxItems = Math.max(200, Number(env && env.MAX_HISTORY_ITEMS) || DEFAULT_MAX_ITEMS);

  try {
    const res = await fetch(upstreamUrl, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": "Mozilla/5.0 (Cloudflare-Worker-SunhotTX/1.0)"
      },
      signal: AbortSignal.timeout(7000)
    });

    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status}`);
    }

    const json = await res.json();
    const incoming = extractRoundsFromPayload(json);
    if (!incoming.length) return;

    const existingMap = new Map(memState.rounds.map((r) => [r.session, r]));
    const newlyAdded = [];

    for (const r of incoming) {
      if (!existingMap.has(r.session)) {
        existingMap.set(r.session, r);
        newlyAdded.push(r);
      }
    }

    if (!newlyAdded.length) {
      if (!memState.lastPrediction && memState.rounds.length) {
        memState.lastPrediction = runCompositeAlgorithm(memState.rounds);
      }
      return;
    }

    newlyAdded.sort((a, b) => a.session - b.session);

    for (const round of newlyAdded) {
      const prevPred = memState.lastPrediction;
      if (prevPred && prevPred.phien_tiep_theo === round.session) {
        const alreadyEval = memState.evaluations.some((e) => e.session === round.session);
        if (!alreadyEval) {
          const isCorrect = prevPred.du_doan === round.result;
          memState.evaluations.push({
            session: round.session,
            predicted: prevPred.du_doan,
            actual: round.result,
            correct: isCorrect
          });
          memState.stats.tong_so_phien += 1;
          if (isCorrect) memState.stats.dung += 1;
          else memState.stats.sai += 1;
        }
      }
    }

    memState.rounds = Array.from(existingMap.values())
      .sort((a, b) => a.session - b.session)
      .slice(-maxItems);

    if (memState.evaluations.length > maxItems) {
      memState.evaluations = memState.evaluations.slice(-maxItems);
    }

    memState.lastPrediction = runCompositeAlgorithm(memState.rounds);
    memState.lastUpdated = new Date().toISOString();
    memState.lastError = null;

    await saveState(env, ctx);
  } catch (err) {
    memState.lastError = err.message || String(err);
  }
}

function buildPredictionJson() {
  const pred = memState.lastPrediction || runCompositeAlgorithm(memState.rounds);
  return {
    "@cskhzeuss9": "@cskhzeuss9",
    game_SUNHOT: "SUNHOT",
    phien_tiep_theo: pred.phien_tiep_theo,
    du_doan: pred.du_doan,
    do_tin_cay: pred.do_tin_cay,
    cau_: pred.cau_
  };
}

function buildStatsJson() {
  return {
    "@cskhzeuss9": "@cskhzeuss9",
    game_SUNHOT: "SUNHOT",
    tong_so_phien: memState.stats.tong_so_phien,
    dung: memState.stats.dung,
    sai: memState.stats.sai,
    "tong ✅": memState.stats.dung,
    "tong ❌": memState.stats.sai
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/dudoan") {
      await syncHistoryAndEvaluate(env, ctx);
      return jsonResp(buildPredictionJson(), 200);
    }

    if (pathname === "/thongke") {
      await syncHistoryAndEvaluate(env, ctx);
      return jsonResp(buildStatsJson(), 200);
    }

    if (pathname === "/health") {
      await loadState(env);
      return jsonResp(
        {
          ok: true,
          "@cskhzeuss9": "@cskhzeuss9",
          game_SUNHOT: "SUNHOT",
          stored_rounds: memState.rounds.length,
          last_updated: memState.lastUpdated,
          last_error: memState.lastError
        },
        200
      );
    }

    return jsonResp(
      {
        ok: false,
        endpoints: ["/dudoan", "/thongke", "/health"]
      },
      404
    );
  }
};
