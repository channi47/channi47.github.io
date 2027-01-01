# 실시간 신호등 (`channi47.github.io/signal/`)

전국(서울 · 울산 · 안양) 보행자 횡단보도 신호와 차량(직진 · 좌회전 · 유턴 · 버스) 신호등 잔여 시간을 한 화면에서 실시간으로 확인하고, API 미제공 지역은 직접 측정·보정해 Firebase로 모든 기기와 실시간 공유하는 전면 무료 정적 웹앱입니다.

## 주요 기능

- **전국 3,527곳 초성 통합 검색**: 교차로명·도로명·동이름·한글 초성(`ㅂㅁㅅㄱㄹ`, `ㄱㅇㅌ` 등)으로 즉시 이동 및 딥링크 공유(`?lat=&lng=&lv=&mode=&region=&id=`)
- **즐겨찾기 실시간 보드**: 자주 건너는 출근길 신호들을 저장해 한 화면에서 실시간 카운트다운 확인
- **교차로 8방향 십자 다이어그램**: 서울·울산 교차로의 북·동·남·서 및 대각선 진입로 신호를 지도 방위 그대로 직관적으로 확인
- **황색/정리 신호 & 신뢰도 표기**: `protected-clearance` / `permissive-clearance` 노란색(`#f59e0b`) 별도 표기 및 `[실시간 API]` · `[학습 예측]` · `[사용자 실측]` 배지 구분
- **초록불 전환 알림 & 도보 도달 가이드**: 5초 전/초록불 전환 시 진동·신호음·화면 꺼짐 방지(Wake Lock) + GPS 기반 도보 도달 가능성 안내
- **안양/커뮤니티 원탭 보정**: 바텀 시트 내 원탭 `지금 초록/빨강`, 3스텝 스톱워치 주기 측정, 시간대별(출근·낮·퇴근·심야) 관리, 같은 신호 묶기, 2점 횡단보도 추가/이동

## 아키텍처 (무빌드 ES Modules + 정적 호스팅)

```text
signal/
├── index.html                  # 시맨틱 HTML 셸 + PWA 메타태그
├── manifest.webmanifest        # 홈 화면 추가(PWA) 매니페스트
├── icon.svg                    # 앱 아이콘
├── css/
│   ├── tokens.css              # 교통 신호등 디자인 토큰
│   └── app.css                 # 반응형 UI 스타일시트
├── js/
│   ├── config.js               # 지역 경계·API URL·방위 테이블
│   ├── signal-engine.js        # 순수 신호 파싱·황색·더미필터·EMA 학습·예측·도보가이드
│   ├── search-index.js         # 한글 초성 + 부분일치 통합 검색 인덱스
│   ├── state.js                # 중앙 Pub/Sub 스토어 및 localStorage 영속화
│   ├── api/
│   │   ├── firebase.js         # Firebase RTDB REST/SSE 동기화 & 학습본 이중경로 호환
│   │   └── relay.js            # Cloudflare Worker(/live, /seoul) 중계 & 쿼터 보호
│   ├── map/
│   │   ├── kakao-map.js        # 카카오맵 컨트롤러, 딥링크, 2단계 GPS 팔로우
│   │   └── renderer.js         # 단일 1초 틱 통합 렌더러(클러스터/점/OSM 줄무늬/차량 알약)
│   ├── ui/
│   │   ├── search.js           # 전국 검색 드롭다운
│   │   ├── sheet.js            # 통합 바텀 시트 + 교차로 십자 뷰 + 안양 측정/관리
│   │   ├── favorites.js        # 즐겨찾기 실시간 보드
│   │   ├── alerts.js           # Web Audio + 진동 + Wake Lock 알림
│   │   └── draw.js             # 2점 횡단보도 그리기/위치 이동
│   └── main.js                 # 앱 부트스트랩
├── scripts/
│   └── clean_intersections.py  # 서울/울산 JSON 중복 참조화 및 road 벡터 보정 스크립트
├── tests/
│   └── signal-engine.test.mjs  # Node.js 자동화 단위 테스트 (`node --test`)
└── firebase.rules.json         # Firebase RTDB 보안 규칙 (테스트 모드 만료 전 적용)
```

## 데이터 정제 & 테스트 실행

```bash
# 서울/울산 교차로 JSON 중복/벡터 정제 (멱등)
python3 signal/scripts/clean_intersections.py

# 핵심 엔진·검색·JSON 무결성 단위 테스트
node --test signal/tests/signal-engine.test.mjs
```

## Firebase 보안 규칙 적용

[firebase.rules.json](firebase.rules.json) 내용을 Firebase Console → Realtime Database → **규칙(Rules)** 탭에 붙여넣어 게시하세요 (`2027-01-30` 테스트 모드 만료 전 적용 권장).
