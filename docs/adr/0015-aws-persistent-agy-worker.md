# ADR-0015: AWS 영속 Antigravity (`agy`) 워커 — Fargate + 전용 KMS 암호화 EFS 액세스 포인트

- <strong>상태</strong>: 개정됨 (2026-12-31, Issue #31 — 기본 AWS 실행 경로를 Secrets Manager + 일회성 Fargate Spot으로 전환; 영속 Fargate+EFS는 선택적 대안으로 유지)
- <strong>선행 결정</strong>: [ADR-0008 AWS 단일 실행 경로](./0008-aws-single-path-and-verified-draft-pr.md), Issue #27 (<code>agy</code> 로컬·자체 호스팅 워커)
- <strong>관련 문서</strong>: [Antigravity CLI 워커 안내](../agy-worker.md), [AWS Runtime CDK](../../infrastructure/aws-runtime/README.md)

## 개정 (2026-12-31, Issue #31)

2026-12-14 Linux <code>arm64</code> 헤드리스 컨테이너 실측(<code>agy</code> v1.5.30)에서 아래 사실을 확인했다.

1. <code>agy login --no-browser</code>는 <code>~/.gemini/antigravity-cli/antigravity-oauth-token-unified</code>와 0바이트 마커 파일 <code>antigravity-oauth-token-unified-session</code>을 생성한다. 두 파일을 새 일회성 컨테이너로 복사하면 <code>agy login --status</code>와 <code>agy -p</code>가 재로그인 없이 통과한다.
2. 만료를 유도해 OAuth 갱신을 실행해도 Google OAuth <code>refresh_token</code>은 교체되지 않으며, 원본 스냅샷을 복사한 다른 컨테이너의 갱신·실행도 무효화되지 않는다.
3. 본인 1인 단독 운영 환경에서 Secrets Manager 등록은 다중 사용자 공유가 아닌 암호화 보관 목적이다.

이에 따라 기본 AWS 실행 경로는 <strong>Secrets Manager (<code>hivemind-runtime/model-subscription-auth</code>의 <code>agy</code> 키) + 기존 일회성 Fargate Spot AI 워커(<code>Dockerfile.worker</code>, <code>HIVEMIND_AGY_DISPATCH_MODE=spot</code>)</strong>로 전환한다. 운영자는 <code>make auth-agy</code>로 인증을 갱신한다. 기존 전용 KMS EFS 영속 워커(<code>HIVEMIND_AGY_DISPATCH_MODE=persistent</code>)와 자체 호스팅 워커(<code>HIVEMIND_AGY_DISPATCH_MODE=self_hosted</code>)는 선택적 모드로 유지하며, API 키·ADC·GCP 종량제 환경변수 차단은 그대로 유지한다.

## 배경

선행 이슈 #27에서 공식 `agy` CLI(v1.5.25)의 로컬 및 자체 호스팅 SW 전달 워커 경로를 구현했다. 그러나 개인 구독(소비자 계정) 기반 `agy`는 정적 OAuth 토큰 환경 변수를 제공하지 않으며, 소비자 OAuth 토큰을 AWS Secrets Manager(`model-subscription-auth`)로 추출하거나 일회성 Fargate Spot 컨테이너로 복사하는 방식은 보안·구독 경계상 금지한다.

대신 `agy`는 헤드리스 Linux 환경에서 포트 포워딩 없이도 원격 브라우저 OOB(out-of-band) 로그인(`agy acp --login`)을 지원하고, D-Bus 키링이 없을 때 파일 기반 OAuth 저장소(`$HOME/.gemini`)로 자동 전환해 1시간 액세스 토큰 만료 전에 자동 갱신을 수행한다. 따라서 AWS 단일 실행 경로(`infrastructure/aws-runtime`) 안에서 `agy`를 무인으로 실행하려면 **영속 OAuth 저장소 + 1회 AWS SSM OOB 로그인 + 유휴 비용 `$0/hr` 통제**를 만족하는 영속 워커 아키텍처 결정이 필요하다.

## 후보 비교

| 기준 | 후보 1: EC2 + KMS 암호화 EBS | 후보 2: Fargate + 전용 KMS 암호화 EFS 액세스 포인트 (채택) |
|---|---|---|
| 유휴 비용 | 정지 시 컴퓨트 `$0`, 10~20GB gp3 EBS 월 `$0.80~$1.60` 상시 발생 | 미실행 시 컴퓨트 `$0/hr`, EFS `~10MB` 월 `~$0.003` (`$0.30/GB-월`) |
| 작업 공간 격리 | 단일 OS 호스트 재사용. 작업별 격리를 위해 호스트 내 Docker/컨테이너 런타임·OS 패치·UserData 유지 필요 | 작업 실행마다 별도 Firecracker microVM + 일회성 태스크 스토리지(`/app/.work`) 자동 초기화. 영속 영역은 `/agy-home` 마운트뿐 |
| 1회 SSM OOB 로그인 | EC2 SSM Agent + Instance Profile 관리 필요 | ECS Exec(`enableExecuteCommand: true`, `initProcessEnabled: true`)로 기존 Control Plane과 동일한 SSM Session Manager 경로 재사용 |
| 네트워크·저장소 격리 | 별도 EC2 SG 및 EBS 볼륨 | 기존 무NAT·무인바운드 VPC 그대로 사용. Control Plane SQLite EFS와 **완전히 분리된 전용 EFS + 전용 SG**로 상호 마운트 차단 |
| 유휴 자동 종료·TTL | OS 내부 shutdown 데몬 + 외부 EC2 Stop/TTL 감시 필요 | On-Demand 단독 `RunTask` 방식이므로 프로세스가 유휴/인증만료/최대수명 도달 시 정상 종료하면 ECS가 재기동하지 않고 즉시 `$0/hr`로 정지 + 5분 EventBridge TTL Guard Lambda 이중 보호 |
| 기존 스택 일관성 | 신규 EC2 AMI/UserData/SSM 수명주기 도입 | `AwsRuntimeStack`의 기존 Fargate + EFS + KMS + Cloud Map + EventBridge TTL Guard 패턴 100% 재사용 |

## 결정

**후보 2(AWS ECS Fargate On-Demand + 전용 KMS 암호화 EFS 액세스 포인트 + ECS Exec SSM OOB 로그인)**를 채택한다.

### 1. 저장소·네트워크·IAM 3자 분리

1. **전용 KMS 암호화 EFS (`AgyWorkerAuthData`)**:
   - Control Plane의 SQLite EFS(`ControlPlaneData`)와 물리적으로 분리된 별도 EFS 파일 시스템을 `PRIVATE_ISOLATED` 서브넷에 생성한다(`artifactKey` KMS 암호화, `transitEncryption: 'ENABLED'`, IAM 인증 강제).
   - 전용 액세스 포인트 `/agy-auth`(POSIX `uid: 1000, gid: 1000`, `0700`)를 컨테이너의 `/agy-home`에 마운트한다.
   - 전용 보안 그룹 `AgyEfsSecurityGroup`은 `AgyWorkerSecurityGroup`에서의 NFS(`2049`)만 허용하며, `AgyWorkerSecurityGroup`은 **퍼블릭 인바운드 규칙 0개**와 최소 아웃바운드(HTTPS `443`, Control Plane `4310`, `AgyEfsSecurityGroup` `2049`)만 허용한다.
2. **최소 권한 IAM 및 3자 비밀 분리**:
   - `AgyWorkerExecutionRole`: `AmazonECSTaskExecutionRolePolicy` + `WorkerTokenSecret` 읽기만 허용한다. `OperatorTokenSecret`, `AgentTokenSecret`, `ModelSubscriptionAuthSecret`, `GithubDraftPrSecret`, `HfReleaseTokenSecret` 접근은 전부 금지한다.
   - `AgyWorkerTaskRole`: `AgyWorkerAuthData` EFS 마운트/쓰기 + ECS Exec용 `ssmmessages:*`만 허용한다. Secrets Manager, S3, Aurora DSQL, EC2, ECS 제어 권한은 **전혀 부여하지 않는다**.
   - 워커는 Cloud Map 내부 주소(`http://control-plane.<prefix>.internal:4310`)를 통해 기존 Control Plane HTTP 아티팩트 릴레이(`/api/delivery/workers/claim`, `/bundle`, `/patch`, `/worker-completed`)로만 통신한다.
   - 독립 검증은 기존 **Fargate Spot Verifier**가, PR 생성은 신뢰된 **Draft PR Publisher**(`verifiedTreeHash === prTreeHash`)가 그대로 담당한다.
3. **1회 SSM OOB 로그인 및 무인 기동**:
   - 운영자는 `scripts/aws-agy-ssm-login.ts`(또는 `make aws-agy-login`)로 `AgyWorkerTaskDef`의 Fargate 태스크(`enableExecuteCommand: true`)를 기동하고 `aws ecs execute-command`로 `agy acp --login`을 실행한다. OOB 인증 코드를 로컬 브라우저에서 발급받아 붙여넣으면 OAuth 세션이 `/agy-home/.gemini`(KMS EFS)에 영속 저장된다.
   - 전용 최소 권한 역할 `AgySsmLoginRole`은 `AgyWorkerTaskDef`의 1회 로그인용 `RunTask`/`StopTask`/`ExecuteCommand`만 허용하며 비밀·Control Plane Exec 권한을 갖지 않는다.
   - 승인된 `provider: "agy"` 작업은 여전히 일회성 Fargate Spot 워커로 배정하지 않는다(`DeliveryOrchestrator.dispatchWorker`는 409 거부 유지). 대신 Control Plane이 `AwsPersistentAgyWorkerDriver`로 실행 중인 `agy-worker` 태스크 유무를 `ecs:ListTasks`로 확인한 뒤, 없을 때만 On-Demand Fargate 태스크 1개를 기동한다.

### 2. 자격 격리, 동시성 직렬화, 만료 Fail-Fast, 유휴/TTL 가드

1. **작업 공간·자격 격리 및 비밀 유출 차단**:
   - 작업별 소스 복원·실행 경로(`HIVEMIND_WORK_ROOT=/app/.work`)와 영속 자격 경로(`HIVEMIND_AGY_AUTH_HOME=/agy-home`)의 중첩을 시작 시 거부한다.
   - `/agy-home/.gemini` 권한을 `0700`으로 강제하고, `HIVEMIND_AGY_REQUIRE_SANDBOX=true`로 `--sandbox` 비활성화를 금지한다.
   - `collectAgyCredentialSecrets()`가 메모리 안에서만 `~/.gemini` 자격 파일의 토큰 값을 수집해 CLI 출력 마스킹과 `assertPatchHasNoSecrets()`에 전달하고, `assertPatchHasNoSecrets()`는 `ya29.*`, `1//*`, `AIza*`, 개인키 헤더 패턴도 추가로 차단한다.
2. **동시 실행 직렬화**:
   - Control Plane은 `ListTasks`로 이미 실행·대기 중인 `agy-worker` 태스크가 있으면 중복 기동하지 않는다.
   - 워커 프로세스는 EFS 내 배타 잠금 파일(`/agy-home/.hivemind-agy.lock`, `O_CREAT | O_EXCL`, stale TTL 복구 포함)을 획득한 뒤에만 `agy`를 실행해 동시 토큰 갱신 쓰기 경합을 원천 방지한다.
3. **인증 만료 즉시 실패(Fail-Fast)**:
   - `agy`가 OAuth 만료·폐기(`invalid_grant`, `auth_expired`) 또는 대화형 OOB 로그인 프롬프트(`accounts.google.com/o/oauth2`, 인증 코드 입력 요청)를 출력하고 대기하려 하면 타임아웃을 기다리지 않고 즉시 자식 프로세스를 중단해 `Authentication expired`로 실패 보고한다.
   - `HIVEMIND_AGY_EXIT_ON_AUTH_EXPIRED=true` 설정 시 워커가 즉시 정상 종료해 Fargate 과금을 멈추고 운영자의 SSM 재로그인을 기다린다.
4. **이중 유휴·TTL 가드**:
   - 내부 가드: `HIVEMIND_AGY_IDLE_TIMEOUT_MS`(기본 15분) 유휴 종료 + `HIVEMIND_AGY_MAX_LIFETIME_MS`(기본 2시간) 최대 수명 종료.
   - 외부 가드: 5분 주기 EventBridge `AgyWorkerTtlGuardFn` Lambda가 `HIVEMIND_AGY_MAX_LIFETIME_MS`를 초과한 `agy-worker` 태스크만 선별해 `ecs:StopTask`로 강제 종료한다(Control Plane 장애 시에도 동작).

### 3. 명시적 제외 범위 유지

- `GEMINI_API_KEY`, `AGY_ADC_AUTH`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_GENAI_USE_VERTEXAI` 등 API 키·ADC·GCP/Enterprise 종량제 경로는 `HIVEMIND_AGY_STRICT_AUTH_ENV=true` 및 `processEnvironment(..., 'agy')`에서 차단한다.
- 소비자 OAuth 토큰의 Secrets Manager(`model-subscription-auth`) 복제 및 멀티 리전 Fargate Spot Spoke 팬아웃은 계속 금지한다.

## 결과

- **장점**: 퍼블릭 인바운드 0, NAT/ALB/EIP 0, 유휴 컴퓨트 `$0/hr`, 저장소 월 `~$0.003`, 3자 비밀 분리 유지, 기존 독립 검증기 및 `verifiedTreeHash === prTreeHash` Draft PR 불변식 그대로 보존.
- **운영 주의**: 최초 1회(또는 Google OAuth 리프레시 토큰 폐기·만료 시) 운영자가 `scripts/aws-agy-ssm-login.ts`로 OOB 로그인을 수행해야 한다. 워커 이미지는 공식 Linux `agy` 바이너리 URL과 SHA-256을 고정해 빌드·푸시한다(`infra/aws/Dockerfile.agy-worker`).
