// Cloudflare Worker: shindang-saju-2027
// - POST /api/reading        -> Gemini 사주 풀이 (유료 리포트급 딥 공수 + 1줄 고민 질문 맞춤 직답)
// - OPTIONS /api/reading     -> 204
// - POST /api/compatibility  -> Gemini 두 사람 궁합 풀이 (명식 교차 작용 + 관계 유형 + 1줄 고민 직답)
// - OPTIONS /api/compatibility -> 204
// - POST /api/unlock         -> 유료 열람 코드 검증 (성공 시 stateless 열람 토큰 반환, IP당 하루 15회 제한)
// - OPTIONS /api/unlock      -> 204
// - GET /api/config          -> 공개 설정 (paymentUrl / paywallAt / unlockConfigured, UNLOCK_CODE 비노출)
// - OPTIONS /api/config      -> 204
// - 그 외 모든 요청           -> env.ASSETS (public/ 정적 에셋) 로 전달
//
// 환경변수 (Cloudflare Dashboard -> Workers -> Settings -> Variables and Secrets):
//   GEMINI_API_KEY (Secret, 필수)
//   GEMINI_MODEL (선택, 기본값 "gemini-3.5-flash-lite")
//   DAILY_LIMIT_PER_IP (선택, 기본값 8)
//   UNLOCK_CODE (Secret, 선택) — 결제 후 발송되는 열람 코드. 미설정 시 /api/unlock 이 503
//   PAYMENT_URL (선택) — 1,900원 결제 페이지 URL. /api/config 로 프론트에 전달 (미설정 시 DEFAULT_PAYMENT_URL 사용)

const RATE_BUCKET = new Map();
const RESULT_CACHE = new Map();
const CACHE_MAX = 300;

const TOPIC_LABELS = {
  money: "재물·부업",
  love: "연애·인연",
  move: "이직·변동",
  mind: "마음·건강",
  general: "전반 운세"
};

const COMPAT_RELATIONS = ["연인·썸", "친구", "가족", "직장·동업"];

const COMPAT_RELATION_GUIDE = {
  "연인·썸": {
    guide: "연애·썸 — 끌림, 연락 속도, 질투, 표현 차이, 오래 갈 수 있는지",
    scene: "연락 빈도와 답장 속도, 표현 방식, 다툼 후 화해법, 결혼·장기 연애 가능성"
  },
  "친구": {
    guide: "친구 — 의리, 놀 때 케미, 선 넘는 장난, 질투와 서운함",
    scene: "약속과 돈 거래, 비밀 보관, 모임에서의 역할, 서운함이 쌓이는 지점"
  },
  "가족": {
    guide: "가족 — 혈연, 돌봄과 간섭의 경계, 기대와 부담",
    scene: "부모·형제·자매 사이의 기대, 간섭과 경계, 돌봄 역할 분담, 명절·돈 문제"
  },
  "직장·동업": {
    guide: "직장·동업 — 역할 분담, 돈과 공(功) 배분, 의사결정, 계약",
    scene: "업무 역할, 성과·수익 배분, 의사결정 방식, 계약서와 말의 책임"
  }
};

// ── 두 명식 교차 작용 계산용 명리 테이블 (프론트와 같은 체계) ──
const CX_STEM_HAP = [
  [0, 5, "천간합 갑기합(甲己合·土)"], [1, 6, "천간합 을경합(乙庚合·金)"],
  [2, 7, "천간합 병신합(丙辛合·水)"], [3, 8, "천간합 정임합(丁壬合·木)"],
  [4, 9, "천간합 무계합(戊癸合·火)"]
];
const CX_STEM_CHUNG = [
  [0, 6, "천간충 갑경충(甲庚沖)"], [1, 7, "천간충 을신충(乙辛沖)"],
  [2, 8, "천간충 병임충(丙壬沖)"], [3, 9, "천간충 정계충(丁癸沖)"]
];
const CX_YUKHAP = [
  [0, 1, "육합 자축(子丑)"], [2, 11, "육합 인해(寅亥)"], [3, 10, "육합 묘술(卯戌)"],
  [4, 9, "육합 진유(辰酉)"], [5, 8, "육합 사신(巳申)"], [6, 7, "육합 오미(午未)"]
];
const CX_CHUNG = [
  [0, 6, "육충 자오충(子午沖)"], [1, 7, "육충 축미충(丑未沖)"], [2, 8, "육충 인신충(寅申沖)"],
  [3, 9, "육충 묘유충(卯酉沖)"], [4, 10, "육충 진술충(辰戌沖)"], [5, 11, "육충 사해충(巳亥沖)"]
];
const CX_HYEONG = [
  [2, 5, "형 인사형(寅巳刑)"], [5, 8, "형 사신형(巳申刑)"], [2, 8, "형 인신형(寅申刑)"],
  [1, 10, "형 축술형(丑戌刑)"], [10, 7, "형 술미형(戌未刑)"], [1, 7, "형 축미형(丑未刑)"],
  [0, 3, "형 자묘상형(子卯刑)"]
];
const CX_PA = [
  [0, 9, "파 자유파(子酉破)"], [4, 1, "파 진축파(辰丑破)"], [6, 3, "파 오묘파(午卯破)"],
  [2, 11, "파 인해파(寅亥破)"], [8, 5, "파 신사파(申巳破)"], [10, 7, "파 술미파(戌未破)"]
];
const CX_HAE = [
  [0, 7, "해 자미해(子未害)"], [1, 6, "해 축오해(丑午害)"], [2, 5, "해 인사해(寅巳害)"],
  [3, 4, "해 묘진해(卯辰害)"], [8, 11, "해 신해해(申亥害)"], [9, 10, "해 유술해(酉戌害)"]
];
const CX_WONJIN = [
  [0, 7, "원진 자미원진"], [1, 6, "원진 축오원진"], [2, 9, "원진 인유원진"],
  [3, 8, "원진 묘신원진"], [4, 11, "원진 진해원진"], [5, 10, "원진 사술원진"]
];
const CX_SAMHAP = [
  { set: [11, 3, 7], name: "삼합 해묘미(亥卯未) 목국" },
  { set: [2, 6, 10], name: "삼합 인오술(寅午戌) 화국" },
  { set: [5, 9, 1], name: "삼합 사유축(巳酉丑) 금국" },
  { set: [8, 0, 4], name: "삼합 신자진(申子辰) 수국" }
];
const CX_EL_NAME = { wood: "목(木)", fire: "화(火)", earth: "토(土)", metal: "금(金)", water: "수(水)" };
const CX_EL_KEYS = ["wood", "fire", "earth", "metal", "water"];

function cxPairHit(list, x, y) {
  return list.some(p => (p[0] === x && p[1] === y) || (p[0] === y && p[1] === x));
}

function cxCleanStringList(arr, maxItems = 12, maxLen = 80) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map(v => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean)
    .slice(0, maxItems)
    .map(v => v.slice(0, maxLen));
}

// 프론트가 넘긴 교차 작용(body.cross)을 우선 사용하고,
// 없으면 두 명식의 stems/branches/counts/yongsin 으로 서버에서 직접 계산
function resolveCompatCross(bodyCross, aChart, bChart, aName, bName) {
  if (bodyCross && typeof bodyCross === "object") {
    const cleaned = {
      good: cxCleanStringList(bodyCross.good),
      warn: cxCleanStringList(bodyCross.warn),
      neutral: cxCleanStringList(bodyCross.neutral),
      elements: cxCleanStringList(bodyCross.elements)
    };
    if (cleaned.good.length || cleaned.warn.length || cleaned.neutral.length || cleaned.elements.length) {
      return cleaned;
    }
  }

  const good = [], warn = [], neutral = [], elements = [];
  const seen = new Set();
  const add = (arr, label) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    arr.push(label);
  };
  const cleanIdx = (arr, min, max) => (Array.isArray(arr) ? arr.filter(n => Number.isInteger(n) && n >= min && n < max) : []);
  const aS = cleanIdx(aChart.stems, 0, 10), bS = cleanIdx(bChart.stems, 0, 10);
  const aB = cleanIdx(aChart.branches, 0, 12), bB = cleanIdx(bChart.branches, 0, 12);

  aS.forEach(s1 => bS.forEach(s2 => {
    CX_STEM_HAP.forEach(p => { if (cxPairHit([p], s1, s2)) add(good, p[2]); });
    CX_STEM_CHUNG.forEach(p => { if (cxPairHit([p], s1, s2)) add(warn, p[2]); });
  }));
  aB.forEach(b1 => bB.forEach(b2 => {
    CX_YUKHAP.forEach(p => { if (cxPairHit([p], b1, b2)) add(good, p[2]); });
    CX_CHUNG.forEach(p => { if (cxPairHit([p], b1, b2)) add(warn, p[2]); });
    CX_HYEONG.forEach(p => { if (cxPairHit([p], b1, b2)) add(warn, p[2]); });
    CX_PA.forEach(p => { if (cxPairHit([p], b1, b2)) add(neutral, p[2]); });
    CX_HAE.forEach(p => { if (cxPairHit([p], b1, b2)) add(warn, p[2]); });
    CX_WONJIN.forEach(p => { if (cxPairHit([p], b1, b2)) add(warn, p[2]); });
  }));

  const union = new Set([...aB, ...bB]);
  CX_SAMHAP.forEach(g => {
    if (g.set.every(x => union.has(x)) && g.set.some(x => aB.includes(x)) && g.set.some(x => bB.includes(x))) {
      add(good, g.name);
    }
  });

  const aCounts = (aChart.counts && typeof aChart.counts === "object") ? aChart.counts : {};
  const bCounts = (bChart.counts && typeof bChart.counts === "object") ? bChart.counts : {};
  CX_EL_KEYS.forEach(el => {
    const ca = Number(aCounts[el] || 0), cb = Number(bCounts[el] || 0);
    if (ca === 0 && cb >= 2) elements.push(`${aName}에게 없는 ${CX_EL_NAME[el]}을 ${bName}가 ${cb}자나 채워 줌`);
    if (cb === 0 && ca >= 2) elements.push(`${bName}에게 없는 ${CX_EL_NAME[el]}을 ${aName}가 ${ca}자나 채워 줌`);
  });
  if (aChart.yongsin && CX_EL_KEYS.some(el => CX_EL_NAME[el] === aChart.yongsin && Number(bCounts[el] || 0) > 0)) {
    elements.push(`${aName}의 용신 ${aChart.yongsin} 기운을 ${bName}가 지녀 보완해 줌`);
  }
  if (bChart.yongsin && CX_EL_KEYS.some(el => CX_EL_NAME[el] === bChart.yongsin && Number(aCounts[el] || 0) > 0)) {
    elements.push(`${bName}의 용신 ${bChart.yongsin} 기운을 ${aName}가 지녀 보완해 줌`);
  }
  CX_EL_KEYS.forEach(el => {
    const ca = Number(aCounts[el] || 0), cb = Number(bCounts[el] || 0);
    if (ca >= 3 && cb >= 3) elements.push(`두 사람 모두 ${CX_EL_NAME[el]} 기운이 각각 ${ca}자·${cb}자로 겹쳐 과열될 수 있음`);
  });

  return { good: good.slice(0, 12), warn: warn.slice(0, 12), neutral: neutral.slice(0, 12), elements: elements.slice(0, 12) };
}

// 궁합 응답 정규화: score는 1~99 정수로 안전하게 클램프
function normalizeCompatibility(obj) {
  const src = obj && typeof obj === "object" ? obj : {};
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  let rawScore = src.score;
  if (typeof rawScore === "string") rawScore = parseFloat(rawScore.replace(/[^0-9.\-]/g, ""));
  let score = Number(rawScore);
  if (!Number.isFinite(score)) score = 60;
  score = Math.max(1, Math.min(99, Math.round(score)));
  return {
    score,
    verdict: str(src.verdict),
    chemistry: str(src.chemistry),
    conflict: str(src.conflict),
    advice: str(src.advice),
    year2027: str(src.year2027),
    askReply: str(src.askReply)
  };
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function checkRateLimit(ip, limit, scope = "") {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${scope ? scope + "|" : ""}${ip}|${day}`;
  const count = RATE_BUCKET.get(key) || 0;
  if (count >= limit) return false;
  RATE_BUCKET.set(key, count + 1);
  // Keep memory small
  if (RATE_BUCKET.size > 2000) RATE_BUCKET.clear();
  return true;
}

// ── 유료 잠금(2027-01-02 00:00 KST 즉시 시행 · 신년 한정 오픈가 1,900원) · 열람 코드 검증 ──
const PAYWALL_AT = "2027-01-02T00:00:00+09:00";
const DEFAULT_PAYMENT_URL = "https://www.latpeed.com/products/JBZob";
const UNLOCK_ATTEMPTS_PER_IP_DAY = 15;

function kstDayTag() {
  // KST 기준 YYYYMMDD (stateless 토큰의 날짜 꼬리표)
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10).replace(/-/g, "");
}

async function handleUnlock(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "잘못된 요청 형식입니다." }, 400);
  }

  const code = body && typeof body.code === "string" ? body.code.trim() : "";
  if (!code) {
    return jsonResp({ ok: false, error: "열람 코드를 입력해 주세요." }, 400);
  }

  // 무차별 대입 방지: IP당 하루 15회 (다른 API와 RATE_BUCKET 저장소는 공유하되 키는 분리)
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  if (!checkRateLimit(ip, UNLOCK_ATTEMPTS_PER_IP_DAY, "unlock")) {
    return jsonResp({ ok: false, error: "열람 코드 시도 횟수를 초과했습니다. 내일 다시 시도해 주세요." }, 429);
  }

  const expected = String(env.UNLOCK_CODE || "").trim();
  if (!expected) {
    return jsonResp({ ok: false, error: "결제 열람 코드가 아직 설정되지 않았습니다." }, 503);
  }

  if (code.toUpperCase() !== expected.toUpperCase()) {
    return jsonResp({ ok: false, error: "열람 코드가 맞지 않습니다. 다시 확인해 주세요." }, 401);
  }

  // 외부 DB 없이 검증 가능한 간단한 stateless 토큰 (코드 원문은 담지 않음)
  const token = `${expected.length}-${kstDayTag()}`;
  return jsonResp({ ok: true, unlocked: true, token });
}

function handleConfig(env) {
  const rawPay = String(env.PAYMENT_URL || "").trim() || DEFAULT_PAYMENT_URL;
  // http(s) URL만 공개 (javascript: 등 위험한 스킴 차단)
  const paymentUrl = /^https?:\/\//i.test(rawPay) ? rawPay : "";
  return jsonResp({
    ok: true,
    paymentUrl,
    paywallAt: PAYWALL_AT,
    unlockConfigured: Boolean(String(env.UNLOCK_CODE || "").trim())
  });
}

// 모델이 가끔 감싸는 마크다운 코드 펜스나 앞뒤 잡문을 걷어내고 JSON을 안전하게 파싱
function parseJsonLoose(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {}
  }
  return null;
}

// 기존 키(quote, personality, yearSummary, money, work, warn, askReply)를 유지하면서
// 새 키(love, quarterFlow, luckyActions)를 항상 같은 모양으로 정규화
function normalizeReading(obj) {
  const src = obj && typeof obj === "object" ? obj : {};
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const qf = src.quarterFlow && typeof src.quarterFlow === "object" ? src.quarterFlow : {};
  const actions = Array.isArray(src.luckyActions)
    ? src.luckyActions.map(str).filter(Boolean).slice(0, 3)
    : [];
  return {
    quote: str(src.quote),
    personality: str(src.personality),
    yearSummary: str(src.yearSummary),
    money: str(src.money),
    work: str(src.work),
    love: str(src.love),
    warn: str(src.warn),
    quarterFlow: {
      q1: str(qf.q1),
      q2: str(qf.q2),
      q3: str(qf.q3),
      q4: str(qf.q4)
    },
    luckyActions: actions,
    askReply: str(src.askReply)
  };
}

async function handleReading(request, env) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResp({ ok: false, error: "GEMINI_API_KEY가 아직 설정되지 않았습니다." }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "잘못된 요청 형식입니다." }, 400);
  }

  const name = String(body.name || "그대").trim().slice(0, 12);
  const gender = body.gender === "F" ? "여성(곤명)" : "남성(건명)";
  const chart = body.chart || {};
  const topic = String(body.topic || "general").slice(0, 20);
  const topicLabel = TOPIC_LABELS[topic] || topic;
  // 손님이 직접 적은 1줄 고민 질문 (선택, 앞뒤 공백 제거 후 150자 제한)
  const question = String(body.question || "").trim().slice(0, 150);

  if (!chart.pillarsText || !chart.dayMaster) {
    return jsonResp({ ok: false, error: "사주 명식 데이터가 부족합니다." }, 400);
  }

  // Cost-bomb protection: simple per-IP daily cap
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const dailyLimit = Number(env.DAILY_LIMIT_PER_IP || 8);
  if (!checkRateLimit(ip, dailyLimit)) {
    return jsonResp({ ok: false, error: `하루 무료 풀이 한도(${dailyLimit}회)를 모두 사용했습니다.` }, 429);
  }

  // Cache identical chart + topic + question so repeat clicks cost $0
  // (q를 키에 넣어서 다른 질문끼리 캐시가 절대 섞이지 않게 함)
  const cacheKey = JSON.stringify({
    p: chart.pillarsText,
    g: gender,
    t: topic,
    y: chart.year2027God,
    q: question
  });
  if (RESULT_CACHE.has(cacheKey)) {
    return jsonResp({ ok: true, cached: true, reading: RESULT_CACHE.get(cacheKey) });
  }

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const shinsalText = (chart.shinsal || []).join(", ") || "없음";
  const natalRelText = (chart.natalRelations || []).join(", ") || "없음";
  const yearRelText = (chart.year2027Relations || []).join(", ") || "없음";

  const questionBlock = question
    ? `- 손님이 직접 적은 고민 질문: "${question}"`
    : "- 손님이 직접 적은 고민 질문: 없음 (아래 선택 주제에 대해 답하시오)";

  const askGuide = question
    ? `- 손님 질문: "${question}" — 이 질문의 핵심을 그대로 짚어 정면으로 답하시오. 질문 문구를 자연스럽게 인용하고, 이 사람의 원국과 2027 정미년 기운으로 왜 그런지 근거를 대시오. 시기, 선택 기준, 주의점을 반드시 포함하시오.`
    : `- 직접 적은 질문이 없으므로 선택 주제(${topicLabel})에 대해 이 사람의 원국 기준으로 4~5문장 직답하시오.`;

  const prompt = `
당신은 한국 전통 신당에서 자정에 손님을 맞는 사주 풀이 선생님입니다.
아래 명식은 천문 절입 만세력 코드로 이미 정확히 계산된 값입니다. 절대로 사주 팔자나 일주, 오행을 다시 계산하거나 바꾸지 마세요.

[손님 정보]
- 이름: ${name} (${gender})
- 사주 원국: ${chart.pillarsText}
- 일간(본인): ${chart.dayMaster}
- 지장간: ${chart.jijangganText || "없음"}
- 공망: ${chart.gongmang || "없음"}
- 신살: ${shinsalText}
- 원국 내부 합충: ${natalRelText}
- 2027 정미년 십성: ${chart.year2027God || ""} / ${chart.year2027BranchGod || ""} (12운성: ${chart.year2027Stage || ""})
- 2027 정미년과 원국의 작용: ${yearRelText}
- 신강·신약: ${chart.strengthLabel || ""} (${chart.strengthScore || 50}%)
- 용신(보완 기운): ${chart.yongsin || ""}
- 오행 개수: ${JSON.stringify(chart.counts || {})}
- 현재 질문 주제: ${topicLabel}
${questionBlock}

[작성 규칙 — 매우 중요]
1. '신년 한정 오픈가 · 1,900원'을 내고 읽는 유료 심층 리포트 수준으로 길고 촘촘하게 쓰시오. 단, 일반 손님이 3초 만에 이해하도록 **쉬운 일상 한국어**로 쓰시오. (오호둔법, 억부용신, 득령 같은 교과서 한자 용어를 남발하지 말고, 꼭 써야 하면 바로 옆에 쉬운 말로 풀어 쓰시오.)
2. 모든 섹션에서 이 사람의 원국을 구체적으로 짚으시오: 사주 네 기둥(${chart.pillarsText}), 일간(${chart.dayMaster}), 태어난 달의 계절 기운, 신살(${shinsalText}), 원국 내부 합충(${natalRelText}), 2027 정미년과의 작용(${yearRelText}), 신강·신약(${chart.strengthLabel || ""}), 용신(${chart.yongsin || ""}). 이 조합이 생활에서 실제로 어떤 장면으로 나타나는지 적시오.
3. 다른 사람에게도 그대로 붙일 수 있는 뻔한 문장, 누구에게나 맞는 위로, 추상적인 격언은 금지. "좋은 일이 있을 거예요"처럼 속 빈 말 대신 구체적인 장면과 행동을 쓰시오.
4. 분위기는 **자정 신당의 서늘하고 직설적인 공수** 말투("~하오", "~기운이 강하외다", "~조심하시오"를 과하지 않게 자연스럽게)로, 쓸데없는 위로 대신 뼈 때리는 현실 조언을 주시오.
5. 시기와 행동을 구체적으로: 어느 달/분기에 무엇을 조심하고, 어떤 기준으로 결정하고, 무엇을 먼저 하면 되는지 적으시오.
6. 의료·법률·투자·합격·성공을 단정하거나 보장하지 마시오. "~할 수 있소", "~를 조심하시오" 수준의 재미·참고용 조언을 지키시오.
7. 출력은 반드시 아래 JSON 스키마 하나만, 마크다운 코드블록 없이 순수 JSON으로. 모든 필드를 채우고, 전체 JSON이 잘리지 않도록 문장은 짧고 힘 있게 쓰시오.
8. JSON으로 내보내기 전에 모든 문장의 한글 맞춤법·조사(은/는, 이/가, 을/를 등)·띄어쓰기를 한 번 더 점검해, "투바에"처럼 조사가 어색하게 붙은 오타를 바로잡으시오.

[출력 JSON 스키마]
{
  "quote": "2027년을 관통하는 강렬한 한 줄 (18~32자)",
  "personality": "타고난 성격·속내·남들이 잘 모르는 약점 (4~5문장, 원국 일주+월지+신살 구체 반영)",
  "yearSummary": "2027년 정미년 전체 흐름 + 상반기와 하반기 대비 (4~5문장)",
  "money": "2027년 돈·재물·소비·수입 타이밍 구체 조언 (3~4문장)",
  "work": "2027년 일·진로·이직·부업 구체 전략 (3~4문장)",
  "love": "2027년 연애·인연·대인관계·귀인과 조심할 사람 유형 (3~4문장)",
  "warn": "2027년에 꼭 피해야 할 실수/액운과 예방 법 (3~4문장)",
  "quarterFlow": {
    "q1": "1분기(봄·2~4월) 핵심 흐름과 행동 팁 (2문장)",
    "q2": "2분기(여름·5~7월) 핵심 흐름과 행동 팁 (2문장)",
    "q3": "3분기(가을·8~10월) 핵심 흐름과 행동 팁 (2문장)",
    "q4": "4분기(겨울·11~1월) 핵심 흐름과 행동 팁 (2문장)"
  },
  "luckyActions": ["실생활에서 바로 할 2027 개운 행동 1", "개운 행동 2", "개운 행동 3"],
  "askReply": "손님이 직접 적은 고민 질문이 있으면 거기에 정면으로 답하는 5~6문장 맞춤 공수(시기·선택 기준·주의점 포함). 질문이 없으면 선택 주제(${topicLabel})에 대한 4~5문장 직답."
}

[askReply 지침]
${askGuide}
`.trim();

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.85,
            maxOutputTokens: 2048,
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      return jsonResp({ ok: false, error: `AI API 오류 (${res.status})`, detail: errText.slice(0, 200) }, 502);
    }

    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const loose = parseJsonLoose(raw);
    if (!loose || typeof loose !== "object" || Array.isArray(loose)) {
      return jsonResp({ ok: false, error: "AI 응답 해석 실패", detail: raw.slice(0, 160) }, 500);
    }
    const parsed = normalizeReading(loose);

    if (RESULT_CACHE.size >= CACHE_MAX) {
      const firstKey = RESULT_CACHE.keys().next().value;
      RESULT_CACHE.delete(firstKey);
    }
    RESULT_CACHE.set(cacheKey, parsed);

    return jsonResp({ ok: true, cached: false, reading: parsed });
  } catch (err) {
    return jsonResp({ ok: false, error: "AI 응답 해석 실패", detail: String(err).slice(0, 160) }, 500);
  }
}

async function handleCompatibility(request, env) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResp({ ok: false, error: "GEMINI_API_KEY가 아직 설정되지 않았습니다." }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "잘못된 요청 형식입니다." }, 400);
  }

  const a = body && typeof body.a === "object" && body.a ? body.a : {};
  const b = body && typeof body.b === "object" && body.b ? body.b : {};
  const aChart = a.chart && typeof a.chart === "object" ? a.chart : {};
  const bChart = b.chart && typeof b.chart === "object" ? b.chart : {};

  if (!aChart.pillarsText || !aChart.dayMaster || !bChart.pillarsText || !bChart.dayMaster) {
    return jsonResp({ ok: false, error: "두 사람의 사주 명식 데이터가 부족합니다." }, 400);
  }

  const aName = String(a.name || "그대").trim().slice(0, 12) || "그대";
  const bName = String(b.name || "상대").trim().slice(0, 12) || "상대";
  const aGender = a.gender === "F" ? "여성(곤명)" : "남성(건명)";
  const bGender = b.gender === "F" ? "여성(곤명)" : "남성(건명)";
  const relation = COMPAT_RELATIONS.includes(body.relation) ? body.relation : "연인·썸";
  const relInfo = COMPAT_RELATION_GUIDE[relation];
  const question = String(body.question || "").trim().slice(0, 150);

  // Cost-bomb protection: /api/reading 과 같은 IP 일일 한도를 공유
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const dailyLimit = Number(env.DAILY_LIMIT_PER_IP || 8);
  if (!checkRateLimit(ip, dailyLimit)) {
    return jsonResp({ ok: false, error: `하루 무료 풀이 한도(${dailyLimit}회)를 모두 사용했습니다.` }, 429);
  }

  const cross = resolveCompatCross(body.cross, aChart, bChart, aName, bName);

  // 같은 두 명식 + 관계 + 질문 + 교차 작용이면 캐시 재사용 (구분 접두사 "compat|")
  const cacheKey = "compat|" + JSON.stringify({
    a: [aChart.pillarsText, aChart.dayMaster, aGender],
    b: [bChart.pillarsText, bChart.dayMaster, bGender],
    r: relation,
    q: question,
    c: cross
  });
  if (RESULT_CACHE.has(cacheKey)) {
    return jsonResp({ ok: true, cached: true, compatibility: RESULT_CACHE.get(cacheKey) });
  }

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  const personBlock = (label, name, genderText, chart) => `
[${label} — ${name} (${genderText})]
- 사주 원국: ${chart.pillarsText}
- 일간(본인): ${chart.dayMaster}
- 일주: ${chart.dayPillar || "미상"} / 띠: ${chart.zodiac || "미상"}
- 지장간: ${chart.jijangganText || "없음"}
- 공망: ${chart.gongmang || "없음"}
- 신살: ${(Array.isArray(chart.shinsal) ? chart.shinsal : []).join(", ") || "없음"}
- 원국 내부 합충: ${(Array.isArray(chart.natalRelations) ? chart.natalRelations : []).join(", ") || "없음"}
- 신강·신약: ${chart.strengthLabel || "미상"} (${chart.strengthScore != null ? chart.strengthScore : 50}%)
- 용신(보완 기운): ${chart.yongsin || "미상"}
- 오행 개수: ${JSON.stringify(chart.counts || {})}
- 2027 정미년 십성: ${chart.year2027God || ""} / ${chart.year2027BranchGod || ""} (12운성: ${chart.year2027Stage || ""})
- 2027 정미년과 원국의 작용: ${(Array.isArray(chart.year2027Relations) ? chart.year2027Relations : []).join(", ") || "없음"}`.trim();

  const prompt = `
당신은 한국 전통 신당에서 자정에 두 사람의 명식을 맞대어 궁합을 보는 사주 풀이 선생님입니다.
아래 두 명식과 교차 작용은 천문 절입 만세력 코드로 이미 정확히 계산된 값입니다. 절대로 사주 팔자·일주·오행을 다시 계산하거나 바꾸지 마세요.

[관계 유형]
- ${relation} (${relInfo.guide})

${personBlock("손님 A", aName, aGender, aChart)}

${personBlock("상대 B", bName, bGender, bChart)}

[두 명식 교차 작용 — 만세력 코드 계산 결과]
- 좋은 합·보완: ${cross.good.join(", ") || "뚜렷한 합 없음"}
- 부딪힘·주의(충·형·해·원진): ${cross.warn.join(", ") || "뚜렷한 충·형 없음"}
- 약한 마찰(파 등): ${cross.neutral.join(", ") || "없음"}
- 오행 상호 보완: ${cross.elements.join(" / ") || "두드러진 보완 없음"}
- 손님이 직접 적은 궁합 고민: ${question ? `"${question}"` : "없음"}

[작성 규칙 — 매우 중요]
1. '신년 한정 오픈가 · 1,900원'을 내고 읽는 유료 심층 리포트급으로 촘촘하게 쓰되, 일반 손님이 3초 만에 이해하도록 **쉬운 일상 한국어**로 쓰시오. (오호둔법·억부용신 같은 교과서 한자 용어를 남발하지 말고, 꼭 써야 하면 바로 옆에 쉬운 말로 풀어 쓰시오.)
2. 반드시 두 사람의 실제 데이터를 구체적으로 짚으시오: A의 원국(${aChart.pillarsText})·일간(${aChart.dayMaster})·오행·용신, B의 원국(${bChart.pillarsText})·일간(${bChart.dayMaster})·오행·용신, 그리고 위 교차 작용(천간합·육합·삼합·육충·형·파·해·원진·오행 보완)을 각 섹션에 최소 하나씩 이름을 붙여 녹이시오. 어느 쪽 기운이 어느 쪽을 채워 주고 어디서 부딪히는지 구체적으로 쓰시오.
3. 관계 유형(${relation})의 실제 생활 장면으로 번역하시오: ${relInfo.scene}.
4. score는 1~99 정수. 아첨하지 말고 위 교차 작용의 실제 강도에 맞춰 정직하게 매기시오. 좋은 합·보완이 강하면 75~95, 반반이면 50~75, 충·형·원진이 거듭되면 30~55. score와 verdict·chemistry·conflict의 톤이 반드시 일치해야 하오.
5. 다른 사람에게도 그대로 붙일 수 있는 뻔한 문장, 누구에게나 맞는 위로, 추상적인 격언은 금지. "좋은 일이 있을 거예요"처럼 속 빈 말 대신 구체적인 장면과 행동을 쓰시오.
6. 분위기는 **자정 신당의 서늘하고 직설적인 공수** 말투("~하오", "~기운이 강하외다", "~조심하시오"를 과하지 않게 자연스럽게)로, 쓸데없는 위로 대신 뼈 때리는 현실 조언을 주시오.
7. year2027은 2027 정미년(丁未年: 하늘 丁火, 땅 未土)이 두 사람 사이에 만드는 변화와, 두 사람 원국 기준으로 조심할 달/시기(예: 축미충·술미형·자미해·묘유충 등이 걸리는 달, 양력 1월 축월·7월 미월·10월 술월 등)를 구체적으로 쓰시오.
8. 의료·법률·투자·결혼·이별을 단정하거나 보장하지 마시오. "~할 수 있소", "~를 조심하시오" 수준의 재미·참고용 조언을 지키시오.
9. 출력은 반드시 아래 JSON 스키마 하나만, 마크다운 코드블록 없이 순수 JSON으로. 모든 필드를 채우고, 전체 JSON이 잘리지 않도록 문장은 짧고 힘 있게 쓰시오.
10. JSON으로 내보내기 전에 모든 문장의 한글 맞춤법·조사(은/는, 이/가, 을/를, 와/과 등)·띄어쓰기를 한 번 더 점검해, "투바에"처럼 조사가 어색하게 붙은 오타를 바로잡으시오.

[출력 JSON 스키마]
{
  "score": 82,
  "verdict": "강렬한 궁합 한 줄 판정 (16~30자)",
  "chemistry": "두 사람이 서로 끌리는 이유와 케미 (3~4문장, 오행 보완·합 구체 반영)",
  "conflict": "싸우거나 어긋나는 결정적 지점과 촉발 상황 (3~4문장, 충·형·원진 등 반영)",
  "advice": "이 관계를 오래·좋게 가져가기 위한 현실 처방 3가지 (3~4문장, 첫째/둘째/셋째로)",
  "year2027": "2027년 정미년에 두 사람 사이에 생기는 변화와 조심할 달/시기 (3문장)",
  "askReply": "직접 적은 궁합 고민이 있으면 정면 직답 4~5문장, 없으면 관계 유형에 맞춘 핵심 직답 3~4문장"
}

[askReply 지침]
${question
    ? `- 손님이 직접 적은 궁합 고민: "${question}" — 이 질문의 핵심을 그대로 짚어 정면으로 답하는 4~5문장. 질문 문구를 자연스럽게 인용하고, 두 사람의 원국과 교차 작용을 근거로 왜 그런지 대시오. 시기, 선택 기준, 주의점을 반드시 포함하시오.`
    : `- 직접 적은 고민이 없으므로 관계 유형(${relation})에 맞춘 핵심 직답 3~4문장. 두 사람의 원국과 교차 작용을 근거로 지금 가장 조심할 것과 먼저 할 행동을 말하시오.`}
`.trim();

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.85,
            maxOutputTokens: 2048,
            responseMimeType: "application/json"
          }
        })
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      return jsonResp({ ok: false, error: `AI API 오류 (${res.status})`, detail: errText.slice(0, 200) }, 502);
    }

    const data = await res.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const loose = parseJsonLoose(raw);
    if (!loose || typeof loose !== "object" || Array.isArray(loose)) {
      return jsonResp({ ok: false, error: "AI 응답 해석 실패", detail: raw.slice(0, 160) }, 500);
    }
    const parsed = normalizeCompatibility(loose);

    if (RESULT_CACHE.size >= CACHE_MAX) {
      const firstKey = RESULT_CACHE.keys().next().value;
      RESULT_CACHE.delete(firstKey);
    }
    RESULT_CACHE.set(cacheKey, parsed);

    return jsonResp({ ok: true, cached: false, compatibility: parsed });
  } catch (err) {
    return jsonResp({ ok: false, error: "AI 응답 해석 실패", detail: String(err).slice(0, 160) }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/reading" && request.method === "POST") {
      return handleReading(request, env);
    }

    if (url.pathname === "/api/reading" && request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Allow": "POST, OPTIONS",
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/api/compatibility" && request.method === "POST") {
      return handleCompatibility(request, env);
    }

    if (url.pathname === "/api/compatibility" && request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Allow": "POST, OPTIONS",
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/api/unlock" && request.method === "POST") {
      return handleUnlock(request, env);
    }

    if (url.pathname === "/api/unlock" && request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Allow": "POST, OPTIONS",
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/api/config" && request.method === "GET") {
      return handleConfig(env);
    }

    if (url.pathname === "/api/config" && request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Allow": "GET, OPTIONS",
          "Cache-Control": "no-store"
        }
      });
    }

    return env.ASSETS.fetch(request);
  }
};
