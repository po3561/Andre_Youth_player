# 성탄절 로비 송출 구현 계획

**목표** 기존 플레이리스트에서 받은 영상을 확인하고 1층 TV에서 편성 영상, 실시간 채팅, 라이브를 송출한다.

**구성** 기존 API의 음원 및 쇼츠 목록을 사용한다. 행사용 Worker에 정적 화면, SQLite Durable Object, 비공개 행사 영상 버킷을 연결한다.

1. 수용 테스트에서 접수 순번, 승인 대기, 기준 TV 재생권, 라이브 종료 복귀를 검증한다.
2. `api-worker/src/christmas.js`에서 행사 API, 영상 검증과 Range 재생을 연결한다. `api-worker/src/christmas-state.js`에서 재생 편성과 저장 순서를 관리한다.
3. 플레이리스트 첫 화면에 영상 송출하기 버튼을 둔다. 로비 TV에는 중앙 영상과 좌우 채팅·찬양 목록을 배치한다. 모바일 접수 성공 화면에는 생성한 산타 이미지를 사용한다.
4. 기존 관리자 로그인으로 영상·채팅 확인, 편성, Cloudflare Stream HLS 주소 적용을 제공한다.
5. `api-worker/scripts/build-christmas.mjs`로 정적 파일을 준비하고 행사 Worker를 별도 배포한다. 기존 API와 로비 경로를 검증한다.

현재 Wrangler 인증으로 Workers와 R2를 배포할 수 있다. 접수는 비공개 R2에 H.264 MP4/MOV를 저장하며, 현장 라이브는 관리자가 제공하는 Cloudflare Stream 주소를 재생한다. 실물 TV와 현장 라이브 입력은 행사 리허설에서 확인한다.
