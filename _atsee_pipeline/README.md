# ATSee (yaboong.github.io/atsee/)

ATC traffic replay. LiveATC mp3를 드롭하면 그 시각의 ADS-B 항적을 지도에 띄우고 오디오와 싱크해요. 원래 로컬 프로젝트 `yaboong-atsee`(Flask + PostgreSQL)와 화면·동작이 같고, 서버와 DB 없이 블로그(GitHub Pages)에서 서비스됩니다.

```
[GitHub Actions — .github/workflows/atsee-tiles.yml, 매일 09:23 UTC]
  adsblol globe_history 릴리스 (.tar.aa + .tar.ab, 약 3GB)를 스트리밍으로 읽기
    └─ 미국 동부 박스(위도 24–48, 경도 −85 ~ −66) + 동부시간 07:30–16:30만 필터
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

## 용량 (2026-10-27 dump로 측정)

- 하루치: 격자 파일 3,063개, gzip 207MB, 점 1,375만 개, 항공기 1만 6,724대. 7일치는 약 1.5GB예요(R2 무료 저장 10GB).
- 조회 한 번: KBOS 20NM 1시간은 격자 4개(1.5MB), KJFK 40NM 1시간은 격자 18개(6.9MB).
- 원본 Python 로직과 비교 결과: KBOS 20NM에서 항공기 165대와 snapshot 1,799개가 완전히 같았어요. KJFK 40NM에서는 항공기 607대, snapshot 1,800개가 같았고, 반경 경계에 걸린 점 1개만 달랐어요.

## 설정 바꾸기

`build_tiles.py` 맨 위의 `REGION`(범위), `LOCAL_TZ` / `LOCAL_START` / `LOCAL_END`(보관 시간대), `RETENTION_DAYS`(보관 일수). 다음 실행부터 적용되고, `manifest.json`을 통해 페이지에도 자동 반영돼요.

## 참고

- R2에는 지출 상한 기능이 없어요. Cloudflare Billing에 $1 Budget alert를 걸어뒀어요. 알림이 오면 버킷 Settings에서 r2.dev 공개 주소를 끄면 외부 읽기가 바로 막혀요.
- 항적 데이터는 adsb.lol의 ODbL 라이선스예요. 화면 하단 attribution을 유지해 주세요.
- LiveATC 오디오는 사용자 브라우저 안에서만 열리고 업로드되지 않아요.
