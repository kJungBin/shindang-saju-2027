# 신당 2027 AI 사주 — 무료 웹 배포 가이드 (Cloudflare Workers + Gemini API)

## 폴더 구성
- `public/index.html` — 5단계 신당 UI + 정확한 만세력 계산 + `/api/reading` 호출
- `public/shrine.jpg` — 자정 신당 제단 이미지
- `public/bg-eerie.mp3` — 41초 음산한 국악 공포 배경음 루프
- `src/worker.js` — Cloudflare Worker 진입점 (`POST /api/reading` AI 풀이 API: 캐시 + IP당 일일 횟수 제한 내장, 그 외 요청은 `ASSETS` 정적 파일로 전달)
- `wrangler.toml` — Workers 설정 (`main = "src/worker.js"`, `[assets] directory = "./public"`, `binding = "ASSETS"`)

## 배포 방법 (Workers Builds + GitHub, 호스팅 0원)
1. **Google AI Studio**(`https://aistudio.google.com`) 접속 → `Get API key` → 무료 API 키 발급.
   - 주의: 요금 폭탄 방지를 위해 **Google Cloud 결제 예산 알림 / 상한**을 반드시 걸어 두세요.
2. 이 `saju-2027-web` 폴더를 본인 **GitHub 저장소**(`kJungBin/shindang-saju-2027`) `main` 브랜치에 푸시합니다.
3. **Cloudflare Dashboard** → `Workers & Pages` → `Create` → `Workers` → **Import a repository**(Git 연결)로 위 저장소를 선택합니다.
   - Build command: 비워 두거나 `npx wrangler deploy` (Workers Builds가 저장소의 `wrangler.toml`을 읽어 `src/worker.js`를 배포합니다).
   - 저장소 루트가 아니라 `saju-2027-web` 하위 폴더가 앱 루트라면 Root directory를 `saju-2027-web`로 지정하세요.
4. Worker → `Settings` → `Variables and Secrets`에서 아래 환경변수를 추가합니다.
   - `GEMINI_API_KEY` (Secret, 필수): 1번에서 발급받은 키. **이 파일이나 저장소에 절대 적지 마세요.**
   - `GEMINI_MODEL` (선택): 기본값 `gemini-3.5-flash-lite`
   - `DAILY_LIMIT_PER_IP` (선택): 기본값 `8` (하루 1인 무료 요청 상한)
   - `UNLOCK_CODE` (Secret, 선택): 결제 후 발송하는 열람 코드. 2027-01-02부터 즉시 적용된 유료 잠금(`신년 한정 오픈가 1,900원`)에서 `POST /api/unlock` 검증에 사용됩니다. 미설정 시 `503`을 반환합니다.
   - `PAYMENT_URL` (선택): 1,900원 결제 페이지 URL(http/https). `GET /api/config`로 프론트에 전달되며, 코드 수정 없이 Cloudflare Dashboard에서 바꿀 수 있습니다.
5. **Retry deployment**(또는 새 커밋 푸시)하면 `https://shindang-saju-2027.<서브도메인>.workers.dev` 주소로 열립니다.
   - 정적 파일(`index.html`, `shrine.jpg`, `bg-eerie.mp3`)은 `ASSETS` 바인딩으로 그대로 서빙되고, `POST /api/reading`만 Worker가 처리합니다.

## 참고
- 이전 Cloudflare Pages(Functions) 방식은 `wrangler.toml`에 `pages_build_output_dir`만 있어 `npx wrangler deploy`(Workers Builds)에서 실패하므로 Workers + Static Assets 방식으로 전환했습니다.
- API 키가 아직 없어도 `index.html`은 기본 계산 풀이를 안전하게 보여 주도록 설계되어 있습니다.

## 수익화 연결 포인트
- Page 5 `자시 심층 점사`는 `2027-01-02T00:00:00+09:00`(KST)부터 유료 잠금이 적용되어, 열람 코드 없이는 바로 잠긴 화면(`신년 한정 오픈가 · 1,900원`)이 보입니다. 결제 후 받은 열람 코드를 `POST /api/unlock`으로 검증하면 `localStorage["saju_unlock_token"]`에 토큰이 저장되어 잠금이 해제됩니다.
- 유료 `1,900원 리포트`는 사업자등록 + PG 심사(토스페이먼츠 등 약 3~4주) 완료 후 결제 검증 로직을 붙이면 됩니다. 결제 링크는 `PAYMENT_URL` 환경변수로 연결합니다.
- 공개 설정 확인: `GET /api/config` → `{ ok, paymentUrl, paywallAt, unlockConfigured }` (UNLOCK_CODE 원문은 절대 반환하지 않음).
