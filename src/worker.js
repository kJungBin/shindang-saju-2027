// Cloudflare Worker: shindang-saju-2027
// - POST /api/reading   -> Gemini 사주 풀이 (유료 리포트급 딥 공수 + 1줄 고민 질문 맞춤 직답)
// - OPTIONS /api/reading -> 204
// - 그 외 모든 요청      -> env.ASSETS (public/ 정적 에셋) 로 전달
//
// 환경변수 (Cloudflare Dashboard -> Workers -> Settings -> Variables and Secrets):
//   GEMINI_API_KEY (Secret, 필수)
//   GEMINI_MODEL (선택, 기본값 "gemini-3.5-flash-lite")
//   DAILY_LIMIT_PER_IP (선택, 기본값 8)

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

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function checkRateLimit(ip, limit) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${ip}|${day}`;
  const count = RATE_BUCKET.get(key) || 0;
  if (count >= limit) return false;
  RATE_BUCKET.set(key, count + 1);
  // Keep memory small
  if (RATE_BUCKET.size > 2000) RATE_BUCKET.clear();
  return true;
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
1. '신년 한정 오픈가 · 3,900원'을 내고 읽는 유료 심층 리포트 수준으로 길고 촘촘하게 쓰시오. 단, 일반 손님이 3초 만에 이해하도록 **쉬운 일상 한국어**로 쓰시오. (오호둔법, 억부용신, 득령 같은 교과서 한자 용어를 남발하지 말고, 꼭 써야 하면 바로 옆에 쉬운 말로 풀어 쓰시오.)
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

    return env.ASSETS.fetch(request);
  }
};
