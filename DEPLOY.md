# 신당 2027 AI 사주 — 무료 웹 배포 가이드 (Cloudflare Pages + Gemini API)

## 폴더 구성
- `public/index.html` — 5단계 신당 UI + 정확한 만세력 계산 + `/api/reading` 호출
- `public/shrine.jpg` — 자정 신당 제단 이미지
- `public/bg-eerie.mp3` — 41초 음산한 국악 공포 배경음 루프
- `functions/api/reading.js` — 서버리스 AI 풀이 API (캐시 + IP당 일일 횟수 제한 내장)
- `wrangler.toml` — Cloudflare Pages 설정 파일

## 5단계 배포 방법 (호스팅 0원)
1. **Google AI Studio**(`https://aistudio.google.com`) 접속 → `Get API key` → 무료 API 키 발급.
   - 주의: 요금 폭탄 방지를 위해 **Google Cloud 결제 예산 알림 / 상한**을 반드시 걸어 두세요.
2. 이 `saju-2027-web` 폴더를 본인 **GitHub 저장소**에 올립니다.
3. **Cloudflare Dashboard** → `Workers & Pages` → `Create` → `Pages` → GitHub 저장소 연결.
   - Build output directory: `public` (Build command는 비워 두세요!)
4. 배포된 프로젝트 → `Settings` → `Variables and Secrets`에서 아래 환경변수 추가:
   - `GEMINI_API_KEY` (Secret): 1번에서 발급받은 키
   - `GEMINI_MODEL` (선택): 기본값 `gemini-2.5-flash` (원하면 최신 flash 모델명으로 변경)
   - `DAILY_LIMIT_PER_IP` (선택): 기본값 `8` (하루 1인 무료 요청 상한)
5. **재배포(Retry deployment)**하면 즉시 실제 웹 주소(`https://xxx.pages.dev`)가 열립니다!

## 수익화 연결 포인트
- `public/index.html`의 `개운템 제휴 자리`에 **네이버 쇼핑커넥트** 링크를 넣으면 광고비 0원으로 바로 수익화됩니다.
- 유료 `990원 리포트`는 사업자등록 + PG 심사(토스페이먼츠 등 약 3~4주) 완료 후 결제 검증 로직을 붙이면 됩니다.
- 참고: API 키가 아직 없어도 `index.html`은 기본 계산 풀이를 안전하게 보여 주도록 설계되어 있습니다.
