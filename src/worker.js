// Cloudflare Worker: shindang-saju-2027
// - POST /api/reading   -> Gemini 사주 풀이 (기존 Pages Function 로직 이전)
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

  if (!chart.pillarsText || !chart.dayMaster) {
    return jsonResp({ ok: false, error: "사주 명식 데이터가 부족합니다." }, 400);
  }

  // Cost-bomb protection: simple per-IP daily cap
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const dailyLimit = Number(env.DAILY_LIMIT_PER_IP || 8);
  if (!checkRateLimit(ip, dailyLimit)) {
    return jsonResp({ ok: false, error: `하루 무료 풀이 한도(${dailyLimit}회)를 모두 사용했습니다.` }, 429);
  }

  // Cache identical chart + topic so repeat clicks cost $0
  const cacheKey = JSON.stringify({
    p: chart.pillarsText,
    g: gender,
    t: topic,
    y: chart.year2027God
  });
  if (RESULT_CACHE.has(cacheKey)) {
    return jsonResp({ ok: true, cached: true, reading: RESULT_CACHE.get(cacheKey) });
  }

  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const prompt = `
당신은 한국 전통 신당에서 자정에 손님을 맞는 사주 풀이 선생님입니다.
아래 명식은 천문 절입 만세력 코드로 이미 정확히 계산된 값입니다. 절대로 사주 팔자나 일주, 오행을 다시 계산하거나 바꾸지 마세요.

[손님 정보]
- 이름: ${name} (${gender})
- 사주 원국: ${chart.pillarsText}
- 일간(본인): ${chart.dayMaster}
- 지장간: ${chart.jijangganText || "없음"}
- 공망: ${chart.gongmang || "없음"}
- 신살: ${(chart.shinsal || []).join(", ") || "없음"}
- 원국 내부 합충: ${(chart.natalRelations || []).join(", ") || "없음"}
- 2027 정미년 십성: ${chart.year2027God || ""} / ${chart.year2027BranchGod || ""} (12운성: ${chart.year2027Stage || ""})
- 2027 정미년과 원국의 작용: ${(chart.year2027Relations || []).join(", ") || "없음"}
- 신강·신약: ${chart.strengthLabel || ""} (${chart.strengthScore || 50}%)
- 용신(보완 기운): ${chart.yongsin || ""}
- 오행 개수: ${JSON.stringify(chart.counts || {})}
- 현재 질문 주제: ${topic}

[작성 규칙 — 매우 중요]
1. 일반 손님이 3초 만에 이해하도록 **쉬운 일상 한국어**로 쓰세요. (오호둔법, 억부용신, 득령 같은 교과서 한자 용어를 남발하지 마세요.)
2. **이 사람의 원국 조합(일간+지지+계절+신살+2027년 합충)**이 구체적으로 드러나도록 쓰세요. 다른 사람과 절대 비슷하게 보이지 않아야 합니다.
3. 분위기는 **자정 신당의 서늘하고 직설적인 공수** 말투(예: "~하오", "~기운이 강하외다", "~조심하시오"를 과하지 않게 자연스럽게)로, 쓸데없는 위로 대신 뼈 때리는 현실 조언을 주세요.
4. 의료·법률·투자 단정은 피하고 재미·참고용 조언 수준을 지키세요.

반드시 아래 JSON 스키마로만 응답하세요 (마크다운 코드블록 없이 순수 JSON):
{
  "quote": "2027년을 관통하는 강렬한 한 줄 (18~30자)",
  "personality": "타고난 성격과 속내 직설 풀이 (2~3문장, 이 사람 고유 일주·신살 반영)",
  "yearSummary": "2027년 정미년 전체 흐름 풀이 (2~3문장, 2027 합충·용신 반영)",
  "money": "2027년 돈·재물 조언 (2문장)",
  "work": "2027년 일·진로·부업 조언 (2문장)",
  "warn": "2027년 꼭 피해야 할 실수/액운 (2문장)",
  "askReply": "현재 선택 주제(${topic})에 대한 1:1 신당 맞춤 직답 (2~3문장)"
}`.trim();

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
    const parsed = JSON.parse(raw);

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
