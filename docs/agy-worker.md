# Antigravity CLI (`agy`) 로컬·자체 호스팅 워커 안내

## 허용 경계와 제외 범위

- **허용 범위:** 워커 호스트에서 사용자가 직접 대화형/out-of-band(OOB) 로그인한 수정하지 않은 공식 `agy` 바이너리(v1.5.25 확인)를 비대화형 실행(`agy -p --output-format json|stream-json --mode ... --sandbox --disable-slash-commands [--model ...] [--conversation ...]`)으로 호출한다.
- **명시적 제외·차단 범위:**
  - `GEMINI_API_KEY`, `AGY_ADC_AUTH`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` 등 API 키/ADC 기반 인증 및 GCP/Enterprise 종량제 과금 경로는 지원하지 않으며, 어댑터의 `processEnvironment(..., 'agy')`가 자식 프로세스 환경에서 이를 전달하지 않는다.
  - 소비자 OAuth 토큰을 `hivemind-runtime/model-subscription-auth`(Secrets Manager)에 추출·저장하거나 일회성 Fargate Spot 컨테이너로 복사하는 방식은 금지하며 `aws-worker-auth`, `aws-worker-policy`, `DeliveryOrchestrator.dispatchWorker`에서 코드 수준으로 거부한다.
  - 금액은 임의로 환산하지 않고 `null`(미확정)로 유지하며 CLI가 보고한 토큰 사용량만 저장한다.
  - AWS 영속 인스턴스 프로비저닝과 SSM OOB 로그인 운영 절차는 후속 이슈 범위다.

## 1. 로컬 작업 워커 (`/api/tasks/*`)

서버와 워커에 같은 신뢰 저장소와 테스트 명령을 지정한다. 워커 호스트에서 먼저 `agy` 로그인을 마친다.

```sh
agy --version
export HIVEMIND_REPO_PATH="/absolute/path/to/trusted/repository"
export HIVEMIND_TEST_COMMAND='["npm","run","check"]'
HIVEMIND_PROVIDER=agy HIVEMIND_WORKER_ID=worker-agy-1 npm run worker
```

선택 설정:

- `HIVEMIND_AGY_BIN` (기본값 `agy`): 공식 `agy` 실행 파일 경로
- `HIVEMIND_AGY_MODEL`: 모델 지정(미설정 시 CLI 기본값)
- `HIVEMIND_AGY_MODE` (기본값 `accept-edits`): `accept-edits`, `auto`, `plan`
- `HIVEMIND_AGY_OUTPUT_FORMAT` (기본값 `json`): `json` 또는 `stream-json`
- `HIVEMIND_AGY_SANDBOX` (기본값 `true`): `--sandbox` 적용 여부
- `HIVEMIND_AGY_TIMEOUT_MS` (기본값 `600000`): 실행 시간 제한(ms)

## 2. 자체 호스팅 SW 전달 워커 (`/api/delivery/*`)

`provider: "agy"`로 등록·승인된 SW 전달 작업은 일회성 Fargate Spot에 배정하지 않고 `queued` 상태(`queued_for_self_hosted_worker`)로 유지한다. 자체 호스팅 워커가 HTTP 또는 SSM 포트 포워딩 터널(`make aws-tunnel`)을 통해 작업을 pull/claim한다.

```sh
export HIVEMIND_API_URL="http://127.0.0.1:4310"
export HIVEMIND_WORKER_TOKEN="<worker-token>"
export HIVEMIND_PROVIDER=agy
export HIVEMIND_WORKER_MODE=delivery
export HIVEMIND_WORKER_ID=worker-agy-self-hosted-1
npm run worker
```

동작 흐름:

1. `POST /api/delivery/workers/claim`으로 `agy` 대기 작업을 원자적으로 선점하고 실행 권한(`leaseToken`, 저장소에는 SHA-256 해시만 보관)을 발급받는다.
2. 실행 중 `POST /api/delivery/tasks/:id/heartbeat`로 실행 권한을 갱신하며, 취소·만료 시 즉시 `agy` 프로세스를 중단한다.
3. `GET /api/delivery/tasks/:id/bundle`로 고정 커밋 `git bundle`을 내려받아(SHA-256 검증) 격리된 임시 디렉터리에 복원한다.
4. `agy --version` / `git --version` 프리플라이트 보고 후 공식 `agy -p`를 실행한다(같은 워커 호스트의 이전 반복 대화가 있으면 `--conversation`으로 재개한다).
5. 깨끗한 diff를 수집해 비밀 누출 검사를 통과한 뒤 `POST /api/delivery/tasks/:id/patch`(또는 직접 S3 포트)로 정식 경로 `patches/<taskId>/<runId>.patch`에 업로드하고 `POST /api/delivery/tasks/:id/worker-completed`를 호출한다.
6. 이후 Control Plane이 기존 **독립 검증기**를 기동해 불변 수용 테스트와 `acceptancePathsUnmodified`를 검증하고, 신뢰된 **Draft PR Publisher**가 `verifiedTreeHash === prTreeHash` 일치를 확인한 뒤 Draft PR을 생성한다.
