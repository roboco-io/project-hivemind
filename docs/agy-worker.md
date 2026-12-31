# Antigravity CLI (`agy`) 로컬·자체 호스팅 워커 안내

## 허용 경계와 제외 범위

- <strong>허용 범위:</strong> 수정하지 않은 공식 <code>agy</code> 바이너리(v1.5.30 확인)를 비대화형 실행(<code>agy -p --output-format json|stream-json --mode ... --sandbox --disable-slash-commands [--model ...] [--conversation ...]</code>)으로 호출한다.
- <strong>명시적 제외·차단 범위:</strong>
  - <code>GEMINI_API_KEY</code>, <code>AGY_ADC_AUTH</code>, <code>GOOGLE_API_KEY</code>, <code>GOOGLE_APPLICATION_CREDENTIALS</code> 등 API 키/ADC 기반 인증 및 GCP/Enterprise 종량제 과금 경로는 지원하지 않으며, 어댑터의 <code>processEnvironment(..., 'agy')</code>와 <code>assertNoForbiddenAgyBillingEnv</code>가 이를 차단한다.
  - 금액은 임의로 환산하지 않고 <code>null</code>(미확정)로 유지하며 CLI가 보고한 토큰 사용량만 저장한다.
  - 기본 AWS 실행 경로는 Issue #31 실측에 따라 <strong>Secrets Manager (<code>hivemind-runtime/model-subscription-auth</code>의 <code>agy</code> 키) + 일회성 Fargate Spot AI 워커</strong>다(<code>make auth-agy</code>로 갱신). 영속 Fargate+EFS(<code>HIVEMIND_AGY_DISPATCH_MODE=persistent</code>) 및 자체 호스팅 pull/claim(<code>HIVEMIND_AGY_DISPATCH_MODE=self_hosted</code>) 모드는 선택적으로 유지한다([ADR-0015](adr/0015-aws-persistent-agy-worker.md)).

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

## 3. AWS 영속 워커 (Fargate + 전용 KMS EFS + 1회 SSM OOB 로그인)

AWS 단일 경로(`infrastructure/aws-runtime`)에서는 일회성 Fargate Spot 대신 **On-Demand Fargate + 전용 KMS 암호화 EFS 액세스 포인트(`/agy-auth`, `0700`)** 조합으로 영속 `agy` 워커를 운영한다([ADR-0015](adr/0015-aws-persistent-agy-worker.md)).

### 이미지 빌드 및 푸시

공식 Linux `agy` 바이너리 URL과 SHA-256 체크섬을 고정해 이미지를 빌드·푸시한다(`arm64` 기본, 필요 시 `HIVEMIND_AGY_WORKER_ARCH=X86_64`와 `linux/amd64` 선택).

```sh
docker buildx build --platform linux/arm64 \
  -f infra/aws/Dockerfile.agy-worker \
  --build-arg AGY_BINARY_URL="https://<official-linux-agy-url>" \
  --build-arg AGY_BINARY_SHA256="<64-hex-sha256>" \
  -t <account>.dkr.ecr.ap-northeast-2.amazonaws.com/hivemind-runtime-agy-worker:latest \
  --push .
```

### 1회 AWS SSM OOB 로그인 (`agy acp --login`)

퍼블릭 인바운드 포트나 로컬 포트 포워딩 없이 AWS SSM(ECS Exec)으로 1회 로그인한다.

```sh
make aws-agy-login
# 또는 계획만 미리 확인:
make aws-agy-login ARGS="--dry-run"
```

1. 스크립트가 `HivemindAwsRuntimeStack` 출력을 읽어 `enableExecuteCommand`가 켜진 임시 On-Demand Fargate 태스크를 띄우고 `aws ecs execute-command`로 `agy acp --login`을 실행한다.
2. 터미널에 출력된 Google OAuth URL을 로컬 브라우저에서 열어 로그인한 뒤 OOB 인증 코드를 터미널에 붙여넣는다.
3. OAuth 세션이 KMS 암호화 EFS(`/agy-home/.gemini`, `0700`)에 저장되며, 로그인 종료 시 임시 태스크를 자동 중지해 유휴 컴퓨트 비용을 `$0/hr`로 되돌린다.

### 무인 실행·격리·동시성·유휴/TTL 가드

- **무인 기동**: `provider: "agy"` SW 전달 작업을 승인하거나 검증 실패 후 재시도할 때, Control Plane이 `ecs:ListTasks`로 실행 중인 `agy-worker`가 없을 때만 On-Demand Fargate 태스크 1개를 기동한다.
- **3자 비밀 분리**: `AgyWorkerTaskRole`은 전용 EFS 마운트와 `ssmmessages:*`만 가지며 Secrets Manager(`model-subscription-auth`, GitHub, HF, 운영자 토큰), S3, DSQL, Control Plane SQLite EFS에 일절 접근할 수 없다.
- **작업 공간·자격 격리**: `HIVEMIND_AGY_AUTH_HOME=/agy-home`과 `HIVEMIND_WORK_ROOT=/app/.work`의 중첩을 금지하고 `--sandbox` 비활성화를 거부한다(`HIVEMIND_AGY_REQUIRE_SANDBOX=true`). 실행 전후로 `~/.gemini` 토큰 값을 메모리에서만 수집해 출력 마스킹과 `assertPatchHasNoSecrets`에 반영한다.
- **동시성 직렬화**: EFS 배타 잠금 파일(`/agy-home/.hivemind-agy.lock`, `O_EXCL` + stale TTL 복구)로 동시 OAuth 토큰 갱신 쓰기 경합을 차단한다.
- **만료 Fail-Fast**: 리프레시 토큰 만료·폐기 또는 대화형 OOB 프롬프트 출력 시 타임아웃을 기다리지 않고 즉시 중단해 `Authentication expired`로 보고한 뒤 워커가 종료한다(`HIVEMIND_AGY_EXIT_ON_AUTH_EXPIRED=true`). 운영자는 `make aws-agy-login`으로 재로그인한다.
- **이중 유휴·TTL 가드**: `HIVEMIND_AGY_IDLE_TIMEOUT_MS`(기본 15분) 유휴 종료, `HIVEMIND_AGY_MAX_LIFETIME_MS`(기본 2시간) 최대 수명 종료, 5분 주기 EventBridge `AgyWorkerTtlGuardFn` Lambda가 과금 폭주를 차단한다.
