# ATSee (yaboong.github.io/atsee/)

ATC traffic replay. LiveATC mp3를 드롭하면 그 시각의 ADS-B 항적을 지도에 띄우고 오디오와 싱크해요. 원래 로컬 프로젝트 `yaboong-atsee`(Flask + PostgreSQL)와 화면·동작이 같고, 서버와 DB 없이 블로그(GitHub Pages)에서 서비스됩니다.

```
[GitHub Actions — .github/workflows/atsee-tiles.yml, 매일 09:23 UTC]
  adsblol globe_history 릴리스 (.tar.aa + .tar.ab, 약 3GB)를 스트리밍으로 읽기
    └─ CONUS 박스(위도 24–50, 경도 −125 ~ −66) + 동부 07:30 ~ 서부 16:30만 필터
    └─ UTC 1시간 × 위경도 1° 격자 파일(gzip JSON)로 Cloudflare R2에 업로드
    └─ 7일 지난 날짜 삭제, manifest.json 갱신
[Cloudflare R2]  https://pub-270d845742364f7ab77bb8e984381444.r2.dev
[GitHub Pages]   atsee/ → yaboong.github.io/atsee/ (브라우저가 R2에서 직접 fetch)
```

## 블로그 저장소 안의 위치

| 경로 | 내용 |
|---|---|
| `atsee/` | 정적 웹앱. front matter가 없어서 Jekyll이 그대로 복사해요 |
| `atsee/js/site-config.js` | R2 공개 주소 |
| `atsee/js/traffic-store.js` | 격자 파일 조회 + snapshot 생성 (원본 `db.py` + `adsb_extract.py` 대체) |
| `atsee/js/audio-wav.js` | 브라우저 WAV 변환 (원본 서버 ffmpeg 대체) |
| `_atsee_pipeline/build_tiles.py` | 수집 파이프라인 (밑줄 폴더라 사이트에 안 올라가요) |
| `_atsee_pipeline/dev_server.py` | 로컬 미리보기 |
| `.github/workflows/atsee-tiles.yml` | 매일 실행되는 수집 워크플로 |
| `_atsee_local_data/` | 로컬 테스트용 격자 파일 (gitignore) |

## 로컬 미리보기

블로그 저장소 루트에서:

```bash
python3 _atsee_pipeline/build_tiles.py --date 2026-11-27 --out-dir _atsee_local_data   # GitHub에서 스트리밍 (pip install requests 필요)
python3 _atsee_pipeline/dev_server.py                                                   # http://127.0.0.1:8000/atsee/
```

받아둔 dump가 있으면 `--source-dir <풀어둔 폴더>`나 `--tar <조각1> <조각2>`로도 만들 수 있어요. localhost에서는 `site-config.js`가 자동으로 `/local-data`를 읽어요.

## GitHub Actions 수동 실행

Actions → **ATSee daily ADS-B tiles** → Run workflow:
- 아무것도 안 넣으면: 최근 7일 중 빠진 날짜를 최신순으로 `max_dates`개(기본 2)만큼 채워요.
- `date` 지정: 그 날짜 하나. 이미 있으면 건너뛰고, `force`를 켜면 다시 만들어요.

필요한 Secrets(블로그 저장소): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.

## 데이터 형식

- `manifest.json` — 사용 가능한 날짜, 커버 범위, 시간대, 보관 일수.
- `tiles/<YYYY-MM-DD>/index.json` — 시간(UTC)별로 존재하는 격자 목록. 업로드가 끝나야 마지막에 쓰여서, 이 파일이 있으면 그 날짜가 완성된 거예요.
- `tiles/<YYYY-MM-DD>/<HH>/<latFloor>_<lonFloor>.json.gz`
  ```json
  {"v":1, "hourStartMs":1793109600000,
   "ac":[["a1b2c3","DAL123","A3","A321",[[ms, lat, lon, alt, gs, track], ..., [ms, lat, lon, alt, gs, track, "DAL124", "A3"]]], ...]}
  ```
  `ms`는 그 시간 시작부터의 밀리초예요. 점 끝에 callsign과 category가 붙은 경우는 그 값이 바뀐 지점이고, 뒤의 점들이 이어받아요.

## 커버 범위

- **지역:** CONUS 박스, 위도 24–50°, 경도 −125 ~ −66°.
- **시간:** 동부 07:30부터 서부 16:30까지(서머타임 자동 반영). 겨울에는 UTC 12:30–00:30, 여름에는 11:30–23:30이에요. 동부 08:00 ~ 서부 15:45에 시작하는 LiveATC 녹음이면 항적이 다 떠요.
- **날짜 기준:** 파일은 UTC 날짜로 저장해요. 서부 오후가 UTC 자정을 넘기는 겨울에는, 그 꼬리(00:00–00:30Z)가 다음 UTC 날짜 dump에 들어 있어서 다음 날짜 파일로 저장돼요(`utc_intervals_ms()`).
- **기간:** 최근 7일. 2026-11-28까지는 동부 박스(위도 24–48, 경도 −85 ~ −66, 동부시간 07:30–16:30)로 만들었고, 11/29 배치부터 CONUS예요. 동부 데이터는 일주일 안에 자연스럽게 빠져요.

## 용량 (2026-10-27 dump로 측정)

- CONUS 하루치: 격자 파일 15,600개, gzip 681MB, 점 4,568만 개, 항공기 4만 2,987대. 7일치는 약 4.8GB예요(R2 무료 저장 10GB). 쓰기는 월 약 47만 건(무료 100만 건).
- (참고) 이전 동부 박스 하루치: 격자 파일 3,063개, 207MB, 점 1,375만 개.
- 조회 한 번: KBOS 20NM 1시간은 격자 4개(1.5MB), KJFK 40NM 1시간은 격자 18개(6.9MB).
- 원본 Python 로직과 비교 결과: KBOS 20NM에서 항공기 165대와 snapshot 1,799개, KLAX 30NM에서 항공기 463대와 snapshot 1,799개가 완전히 같았어요. KJFK 40NM에서는 항공기 607대, snapshot 1,800개가 같았고, 반경 경계에 걸린 점 1개만 달랐어요.

## 설정 바꾸기

`build_tiles.py` 맨 위의 `REGION` / `REGION_NAME`(범위), `WINDOW_START` / `WINDOW_END` / `WINDOW_TEXT`(보관 시간대), `RETENTION_DAYS`(보관 일수). 다음 실행부터 적용되고, `manifest.json`을 통해 페이지에도 자동 반영돼요.

## 참고

- R2에는 지출 상한 기능이 없어요. Cloudflare Billing에 $1 Budget alert를 걸어뒀어요. 알림이 오면 버킷 Settings에서 r2.dev 공개 주소를 끄면 외부 읽기가 바로 막혀요.
- 항적 데이터는 adsb.lol의 ODbL 라이선스예요. 화면 하단 attribution을 유지해 주세요.
- LiveATC 오디오는 사용자 브라우저 안에서만 열리고 업로드되지 않아요.

## Runway/taxiway 데이터 (월 1회)

`build_airport_features.py`가 `atsee/data/airports.js`에 있는 CONUS 공항 중
large/medium 공항 전체와, K로 시작하는 4글자 ICAO 코드를 가진 small 공항
(KDVT처럼 tower가 있는데 small로 분류된 공항 포함) — 약 2,300개 — 의
runway·taxiway 중심선을 OpenStreetMap(Overpass)에서 받아 같은 R2 버킷에 올립니다.

- `airport-features/<ICAO>.json.gz` — 공항 하나의 runway + taxiway GeoJSON
- `airport-features/index.json` — 들어 있는 공항 목록과 runway/taxiway 개수

`.github/workflows/atsee-airport-features.yml`이 매달 3일에 실행합니다
(runway·taxiway는 거의 안 바뀜). Actions 탭에서 수동 실행할 때 `icao`에
`KBOS KBDL 7B2`처럼 적으면 그 공항들만 추가/갱신합니다 (small 공항도 가능).
전체 용량은 몇 MB 수준입니다.

페이지는 이 파일을 먼저 읽고, 목록에 없는 공항만 브라우저에서 공용
Overpass 서버들에 차례로 물어봅니다.

```bash
# 로컬 테스트 (dev_server.py가 보는 폴더로)
python _atsee_pipeline/build_airport_features.py --icao KBOS KBDL --out-dir _atsee_local_data
```

## 특정 날짜 고정 보관 (pinned dates)

7일이 지난 날짜(예: 10월의 하루)를 계속 두고 싶으면:

1. `_atsee_pipeline/pinned_dates.txt`에 `2026-10-15`처럼 한 줄 추가하고 push
2. Actions → "ATSee daily ADS-B tiles" → Run workflow → `date`에 그 날짜 입력해서 실행

고정한 날짜는 매일 돌아가는 정리(retention)에서 지워지지 않고, 사이트의
"Dates"에 `Nov 21 – Nov 27 (last 7 days), plus Oct 15`처럼 표시됩니다.
파일에서 그 줄을 지우고 push하면 다음 daily 실행 때 삭제됩니다.
하루치(CONUS)는 약 0.7 GB라 R2 무료 10 GB 안에서 몇 개 정도 여유가 있습니다.
목록에 없는 오래된 날짜를 `--date`로 빌드하려고 하면, 바로 지워질 테니
먼저 목록에 추가하라는 메시지와 함께 멈춥니다.
