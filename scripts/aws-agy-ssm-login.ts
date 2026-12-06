import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgySsmLoginArgs, runAgySsmOobLogin } from './lib/aws-agy-ssm-login.js';

const USAGE = `사용법: node --import ./infrastructure/aws-runtime/node_modules/tsx/dist/loader.mjs scripts/aws-agy-ssm-login.ts [옵션]

AWS 영속 Antigravity(agy) Fargate+EFS 워커에 SSM Session Manager(ECS Exec)로 접속해
1회 OOB 로그인(\`agy acp --login\`)을 수행합니다.

옵션:
  --profile <name>          AWS CLI 프로필 (기본값: $AWS_PROFILE 또는 roboco)
  --region <region>         AWS 리전 (기본값: $HIVEMIND_AWS_REGION 또는 ap-northeast-2)
  --stack-name <name>       CloudFormation 스택 이름 (기본값: HivemindAwsRuntimeStack)
  --cluster <name>          ECS 클러스터 이름 (생략 시 스택 출력에서 조회)
  --task-def <arn>          영속 agy 워커 태스크 정의 ARN
  --task-family <family>    영속 agy 워커 태스크 패밀리
  --subnets <s1,s2>         워커 서브넷 ID 목록
  --security-group <sg>     영속 agy 워커 보안 그룹 ID
  --login-timeout-sec <n>   임시 로그인 태스크 최대 유지 초 (60..7200, 기본값: 1800)
  --keep-running            로그인 종료 후 임시 태스크를 자동 중지하지 않음
  --dry-run                 실제 AWS 변경 없이 실행 계획만 출력
  -h, --help                이 도움말 표시
`;

async function main(): Promise<void> {
  const options = parseAgySsmLoginArgs(process.argv.slice(2), process.env);
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  const baseAwsArgs = ['--profile', options.profile, '--region', options.region];
  const result = await runAgySsmOobLogin(options, {
    awsJson(args) {
      const out = execFileSync('aws', [...baseAwsArgs, ...args, '--output', 'json'], {
        encoding: 'utf8',
      });
      return out.trim() ? JSON.parse(out) : {};
    },
    runInteractiveAws(args) {
      const child = spawnSync('aws', [...baseAwsArgs, ...args], {
        stdio: 'inherit',
      });
      if (child.error) throw child.error;
      return child.status ?? 1;
    },
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    log: (line) => console.log(line),
  });

  if (result.exitCode !== 0) {
    process.exitCode = result.exitCode;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
