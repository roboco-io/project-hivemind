#!/usr/bin/env bash
# 서울 Hub 스택(HivemindAwsRuntimeStack)을 배포한다. Control Plane 서비스는 Fargate Spot에서 상시 1개로 운영한다.
# 일시적으로 끄려면 HIVEMIND_CONTROL_PLANE_DESIRED_COUNT=0 을 지정한다.
# 사용법: AWS_PROFILE=<profile> scripts/aws-deploy-hub.sh [diff|deploy]
#
# 배포된 Spoke 스택의 출력에서 다음 설정을 만든다.
#   HIVEMIND_SPOKE_REGIONS            Control Plane 역할에 ECS·PassRole 권한을 줄 Spoke 리전
#   HIVEMIND_MF_REGION_NETWORKS_JSON  Model Factory의 리전별 기본 서브넷·보안 그룹·AMI 조회 파라미터
# HIVEMIND_MF_STORAGE(기본 aurora-dsql)는 Model Factory 원장의 저장소를,
# HIVEMIND_DELIVERY_STORAGE(기본 aurora-dsql)는 SW 전달 작업의 저장소를 정한다.
# HIVEMIND_AWS_SPOKES_JSON은 넣지 않는다. Spoke의 Fargate 워커가 Control Plane에 접속하려면 VPC Peering이
# 필요한데 아직 없기 때문이다. Peering을 배포한 뒤 HIVEMIND_DEPLOY_SPOKES_JSON=1 로 켠다.
# 이 스크립트는 비밀 값을 읽지 않는다.
set -euo pipefail

MODE="${1:-diff}"
PRIMARY_REGION="${HIVEMIND_AWS_REGION:-ap-northeast-2}"
SPOKE_REGIONS="${HIVEMIND_SPOKE_REGIONS:-us-east-2,us-east-1,us-west-2,ap-northeast-1}"
# "none" 은 Spoke 없이 Hub 만 배포한다(부트스트랩의 첫 Hub 배포, 또는 Spoke 를 쓰지 않는 구성).
if [[ "$SPOKE_REGIONS" == "none" ]]; then SPOKE_REGIONS=""; fi
# 기본값은 GPU 드라이버만 있는 기본(base) AMI다. 학습 이미지는 작업을 등록하는 서비스가 compute.amiSsmParameter 나
# regionOverrides 로 정한다. 이 값은 이미지를 적지 않은 작업에만 쓰인다. HIVEMIND_MF_AMI_SSM_PARAMETER 로 바꿀 수 있다.
AMI_PARAM="${HIVEMIND_MF_AMI_SSM_PARAMETER:-/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-amazon-linux-2023/latest/ami-id}"
OUTPUTS_DIR="${HIVEMIND_SPOKE_OUTPUTS_DIR:-/tmp}"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"

ENV_JSON="$(PRIMARY_REGION="$PRIMARY_REGION" SPOKE_REGIONS="$SPOKE_REGIONS" AMI_PARAM="$AMI_PARAM" python3 - <<'PY'
import json, os, subprocess
ami = os.environ["AMI_PARAM"]
networks = {os.environ["PRIMARY_REGION"]: {"amiSsmParameter": ami}}
spokes = []
for region in [r for r in os.environ["SPOKE_REGIONS"].split(",") if r]:
    suffix = "".join(p.capitalize() for p in region.split("-"))
    outputs = json.loads(subprocess.check_output([
        "aws", "cloudformation", "describe-stacks", "--region", region,
        "--stack-name", f"HivemindAwsSpoke{suffix}Stack", "--query", "Stacks[0].Outputs", "--output", "json"]))
    out = {o["OutputKey"]: o["OutputValue"] for o in outputs}
    subnets = out["SpokePublicSubnetIds"].split(",")
    groups = [out["SpokeWorkerSecurityGroupId"]]
    networks[region] = {"subnetIds": subnets, "securityGroupIds": groups, "amiSsmParameter": ami}
    spokes.append({"region": region, "clusterArn": out["SpokeClusterArn"],
                   "workerTaskDefinition": out["SpokeAiWorkerTaskDefArn"],
                   "verifierTaskDefinition": out["SpokeVerifierTaskDefArn"],
                   "subnets": subnets, "securityGroups": groups})
print(json.dumps({"networks": networks, "spokes": spokes}, separators=(",", ":")))
PY
)"

export HIVEMIND_AWS_ACCOUNT_ID="$ACCOUNT_ID"
export HIVEMIND_AWS_REGION="$PRIMARY_REGION"
export HIVEMIND_CONTROL_PLANE_DESIRED_COUNT="${HIVEMIND_CONTROL_PLANE_DESIRED_COUNT:-1}"
if [[ -n "$SPOKE_REGIONS" ]]; then export HIVEMIND_SPOKE_REGIONS="$SPOKE_REGIONS"; else unset HIVEMIND_SPOKE_REGIONS; fi
export HIVEMIND_MF_STORAGE="${HIVEMIND_MF_STORAGE:-aurora-dsql}"
export HIVEMIND_DELIVERY_STORAGE="${HIVEMIND_DELIVERY_STORAGE:-aurora-dsql}"
# 기본값 1: Control Plane과 TTL Guard가 제한된 DB 역할로 DSQL에 접속한다. 이 계정에는 2026-11-27에
# scripts/aws-dsql-apply-roles.ts 를 적용했다. 새 계정이나 새 클러스터에서는 그 스크립트를 먼저 실행해야 하며,
# 실행 전에는 HIVEMIND_RESTRICTED_DSQL_ROLES=0 으로 배포한다. 0으로 배포하면 서비스가 admin 으로 접속한다.
export HIVEMIND_RESTRICTED_DSQL_ROLES="${HIVEMIND_RESTRICTED_DSQL_ROLES:-1}"
HIVEMIND_MF_REGION_NETWORKS_JSON="$(python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["networks"], separators=(",", ":")))' "$ENV_JSON")"
export HIVEMIND_MF_REGION_NETWORKS_JSON
# 알림(이슈 #20): HIVEMIND_NOTIFY_TOPIC_ARN 이 없으면 이름(기본 smf-budget)과 리전(기본 us-east-2)으로 SNS 주제를 찾는다.
# 찾지 못하면 알림 없이 배포한다.
if [[ -z "${HIVEMIND_NOTIFY_TOPIC_ARN:-}" ]]; then
  HIVEMIND_NOTIFY_TOPIC_ARN="$(aws sns list-topics --region "${HIVEMIND_NOTIFY_TOPIC_REGION:-us-east-2}" --query "Topics[?ends_with(TopicArn, ':${HIVEMIND_NOTIFY_TOPIC_NAME:-smf-budget}')].TopicArn | [0]" --output text 2>/dev/null || true)"
  [[ "$HIVEMIND_NOTIFY_TOPIC_ARN" == arn:aws:sns:* ]] || HIVEMIND_NOTIFY_TOPIC_ARN=""
fi
if [[ -n "$HIVEMIND_NOTIFY_TOPIC_ARN" ]]; then export HIVEMIND_NOTIFY_TOPIC_ARN; else unset HIVEMIND_NOTIFY_TOPIC_ARN; fi
# Model Factory 자동 공개(이슈 #20)를 허용할 Hugging Face 저장소 접두사. 빈 값이면 자동 공개를 쓸 수 없다.
# 전달 작업 자동 병합(이슈 #20)을 허용할 저장소. 빈 값이면 자동 병합을 쓸 수 없다.
export HIVEMIND_DELIVERY_AUTO_MERGE_REPOS="${HIVEMIND_DELIVERY_AUTO_MERGE_REPOS-roboco-io/silicon-model-factory}"
# 공용 에이전트 토큰(워커가 모델에 넘기는 토큰)을 묶을 프로젝트. 이 토큰으로 등록한 학습 작업은 항상 이 프로젝트에
# 속하고 프로젝트의 허용 리전·저장 경로·수명·예산 한도가 적용된다. 빈 값이면 묶지 않는다(요청 본문의 projectId 를 따른다).
export HIVEMIND_AGENT_PROJECT_ID="${HIVEMIND_AGENT_PROJECT_ID-silicon-model-factory}"
export HIVEMIND_MF_AUTO_PUBLISH_REPO_PREFIXES="${HIVEMIND_MF_AUTO_PUBLISH_REPO_PREFIXES-roboco-io/}"
if [[ "${HIVEMIND_DEPLOY_SPOKES_JSON:-0}" == "1" ]]; then
  HIVEMIND_AWS_SPOKES_JSON="$(python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["spokes"], separators=(",", ":")))' "$ENV_JSON")"
  export HIVEMIND_AWS_SPOKES_JSON
else
  unset HIVEMIND_AWS_SPOKES_JSON
fi

cd "$(dirname "$0")/../infrastructure/aws-runtime"
case "$MODE" in
  diff)
    cdk diff HivemindAwsRuntimeStack --app 'node --import tsx bin/app.ts'
    ;;
  deploy)
    cdk deploy HivemindAwsRuntimeStack --app 'node --import tsx bin/app.ts' --require-approval never \
      --outputs-file "${OUTPUTS_DIR}/hivemind-aws-runtime-outputs.json"
    ;;
  *)
    echo "usage: $0 [diff|deploy]" >&2
    exit 1
    ;;
esac
