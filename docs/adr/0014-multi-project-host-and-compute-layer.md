# ADR-0014: 멀티 프로젝트 인프라 호스트와 범용 컴퓨팅 레이어

- **상태**: 채택 (구현 완료)
- **날짜**: 2026-11-28
- **관련 문서**: [프로젝트 호스팅 가이드](../guides/project-hosting.md), [ADR-0012 Cloudflare 아카이브](./0012-cloudflare-archive-retention.md)

## 배경

기존 HIVEMIND AWS 단일 경로는 `Model Factory` 도메인 이름(`/api/model-factory/*`, `ModelFactoryStore`, `modelId`, `models/*`)이 Control Plane, MCP, HUD 관제실 곳곳에 결합되어 있었다. HIVEMIND 본래의 역할은 특정 프로젝트 하나에 종속된 런타임이 아니라, **여러 에이전트·자율 루프·Spot 컴퓨팅 프로젝트를 안전하게 호스팅하는 인프라 추상화 레이어**다.

Model Factory(예: `silicon-model-factory`) 역시 HIVEMIND 위에서 실행되는 프로젝트 중 하나로 모델링해야 새 프로젝트를 추가할 때마다 AWS 스택을 중복 배포하지 않고($0 추가 유휴 비용) 일관된 승인·예산·격리 정책을 적용할 수 있다.

## 결정

### 1. 단일 공유 AWS Hub + 논리·IAM 범위 격리

새 프로젝트를 추가할 때 별도 ECS/DSQL/S3 스택을 복제하지 않는다. 단일 AWS Hub(Control Plane + Aurora DSQL + KMS 암호화 S3 + 멀티 리전 Spot Spoke) 위에서 중앙 `ProjectStore`가 프로젝트별 경계를 강제한다.

- **프로젝트 매니페스트(`ProjectRecord`)**: ID(`^[a-z0-9][a-z0-9-]{1,48}$`), 템플릿(`generic`, `model-factory`, `sw-delivery`, `research-collab`), 상태(`active` | `paused` | `archived`), 기능 권한(`delivery`, `compute`, `collab`, `autonomy_triggers`, `hf_release`, `scoped_credentials`, `notifications`), 2단계 예산 정책, **승인 정책(`approvalPolicy`)**, 허용 저장소·리전·S3 접두사·자격 증명 목적.
- **프로젝트별 승인 정책 및 건별 판단 근거 (`packages/core/src/approval-policy.ts`)**: 각 프로젝트는 `minimal_human`(예: Model Factory — 예산·수명·독립검증·보호경로 범위 내 자동 승인) / `balanced` / `manual_first` 모드와 4개 게이트(`compute_launch`, `compute_release`, `delivery_execute`, `delivery_merge`)별 수치 기준을 가진다. 에이전트는 `/request-approval`로 자동/수동 판단을 요청하며 중앙 core가 모든 규칙을 검증해 `auto_approved`·`manual_approval_required`·`rejected`와 규칙별 체크 근거(`ApprovalDecisionRecord`)를 작업·태스크에 영구 기록한다. 에이전트는 수동 검토 에스컬레이션은 항상 가능하지만 정책상 수동 승인 대상을 우회할 수 없다. 관제 UI(`프로젝트` 상세 드로어, `승인 인박스` 건별 판단 근거 이력, 각 작업 상세)에서 정책과 근거를 건별로 감사할 수 있다.
- **프로젝트 전용 에이전트 토큰(`hmproj_...`)**: 발급 시 원문 1회 반환(`Cache-Control: no-store`), 저장소에는 SHA-256 해시만 보관하고 `timingSafeEqual`로 검증한다.
- **교차 프로젝트 격리**: 프로젝트 토큰은 자기 `projectId`의 작업·세션·트리거만 조회·생성할 수 있다. 타 프로젝트 ID를 지정하면 `403`, 타 프로젝트 자원 조회는 존재 여부 추측을 막기 위해 `404`를 반환한다. 프로젝트 상태를 `paused`로 바꾸면 토큰 인증과 신규 실행이 즉시 차단된다.
- **범위 제한 AWS 자격 증명(`POST /api/agent-credentials`)**: 프로젝트용 목적 `project-inputs-upload`, `project-artifacts-read`를 추가하고, 호스트 카탈로그와 프로젝트 정책의 교집합(S3 접두사 `projects/<projectId>/...`, 허용 리전, 허용 목적)만 발급한다.
- **프로젝트 내부 현황 대시보드 인터페이스 (`PUT /api/projects/me/dashboard`, `hivemind_project_report_dashboard`)**: 각 프로젝트가 임의 HTML/JS를 주입하지 않고 플렉서블 선언적 `v1` JSON 스키마(`headline`, `health`, `phase`, KPI `metrics`+`sparkline`, 10종 자유 조합 위젯 `sections[chart|pipeline|board|markdown|log|progress|table|key_value|timeline|alerts]` + 서브 탭 `tab` + 폭 `span`, `https://` 전용 `links`, 최대 64KB)로 내부 현황을 보고하면 중앙 `ProjectStore`가 검증·영속화하고 HIVEMIND HUD가 `textContent`와 순수 SVG(`createElementNS`)만으로 안전하게 렌더링한다.

### 2. 프로젝트별 예산 원장 및 선택적 호스트 전역 천장

중앙 `ComputeStore`가 트랜잭션 안에서 프로젝트별 예산을 독립적으로 강제한다.

1. **프로젝트별 한도 (기본 기준)**: `budget.computeBudgetCapMicros`(프로젝트 누적 예약+정산 상한)와 `budget.maxSingleJobCostMicros`(단일 작업 상한). 한 프로젝트가 예산을 소진해도 다른 프로젝트의 할당량은 영향받지 않으며, 호스트 전체 예산 합계는 등록된 프로젝트들의 `computeBudgetCapMicros` 합으로 집계된다.
2. **선택적 호스트 전역 천장**: 운영자가 `HIVEMIND_COMPUTE_BUDGET_CAP_MICROS`(또는 `globalBudgetCapMicros`)를 명시적으로 설정한 경우에만 모든 프로젝트의 예약+정산 합계를 해당 계정 단위 상한으로 추가 제한한다.

### 3. Model Factory → 범용 컴퓨팅(Universal Compute) 전면 리팩터링

도메인 중립적인 이름과 계약으로 전면 개편하되, 기존 운영 중인 AWS 리소스와 무중단 호환성을 유지한다.

| 이전 (`Model Factory`) | 현재 (`Universal Compute`) | 호환성 메모 |
|---|---|---|
| `/api/model-factory/*` | `/api/compute/*` | 모든 앱·스크립트·MCP·HUD 전면 전환 |
| `ModelFactoryStore` / `ModelFactoryOrchestrator` | `ComputeStore` / `ComputeOrchestrator` | 중앙 정책 경계 유지 |
| `modelId` | `workloadId` + `workloadKind` + `projectId` | 저장된 레거시 문서는 `normalizeComputeJob()`으로 자동 정규화 |
| `awaiting_training_approval`, `training_queued`, `training_running` | `awaiting_launch_approval`, `queued`, `running` | 읽기 시 기존 상태 문자열 자동 변환 |
| `hivemind_mf_*` | `hivemind_compute_*` (+ `hivemind_project_*`) | MCP `default`/`compute`/`project-agent` 프로필 |
| Aurora DSQL `hm_mf_*` 테이블 | 물리 테이블명 `hm_mf_*` 유지 + `hm_projects_*` 3개 추가 | 무중단 업그레이드; 제한 역할 `hm_control_plane`에 3개 테이블 권한 추가, `hm_ttl_guard`는 `hm_projects_*` 접근 금지 |
| EC2 태그 `hivemind:managed-by=hivemind-model-factory` | 기존 태그 유지 + `hivemind:project-id`, `hivemind:workload-id` 추가 | 기존 IAM 조건 및 TTL Guard Lambda 무중단 동작 |

### 4. 프로젝트 부트스트랩 CLI (`npm run project:bootstrap`)

신규 프로젝트 온보딩을 단일 멱등 명령으로 표준화한다(`scripts/project-bootstrap.ts`, `scripts/lib/project-bootstrap.ts`).

- Control Plane 프로젝트 등록(`POST`) 및 재실행 시 갱신(`PATCH`)
- `0600` 권한 프로젝트 전용 에이전트 토큰 파일 발급(출력·보고서에 비밀 미노출)
- 선택적 주기 자율 트리거 등록(안전상 항상 비활성 상태로 생성)
- 선택적 대상 저장소 스캐폴딩(`hivemind.project.json`, `.mcp.json`, `.codex/config.toml`, `ops/autonomy/*`)
- 사람이 웹에서 확인해야 하는 항목(GitHub App 저장소 권한, HF 토큰 조직 권한, 트리거 수동 활성화) 체크리스트 출력

## 결과

- **장점**: 추가 프로젝트당 AWS 유휴 비용 `$0`, 프로젝트별 독립 예산·토큰·S3·리전·저장소 격리, 단일 관제실 HUD(`#project-filter` + `프로젝트` 탭)에서 전체 호스트 운영 가능.
- **운영 주의**: 기존 AWS Aurora DSQL에 업그레이드 배포할 때는 새 `hm_projects_jobs`, `hm_projects_events`, `hm_projects_meta` 테이블과 `hm_control_plane` 권한을 적용(`scripts/aws-dsql-apply-roles.ts`)한 뒤 Control Plane 이미지를 재배포해야 한다.
