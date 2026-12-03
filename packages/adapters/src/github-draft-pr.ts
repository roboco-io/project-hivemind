import { MergeConflictError, type GitHubDraftPrPort, type GitHubDraftPrRequest, type GitHubDraftPrResponse } from './draft-pr-publisher.js';

export interface GitHubDraftPrClientConfig {
  /** Wait before the one retry of a failed ready-for-review or merge call. Default: 3 seconds. */
  retryDelayMs?: number;
  /**
   * While GitHub is still computing whether the PR can merge (`mergeable_state` is `unknown`), a merge
   * answered with 405 is tried again after this wait, up to 6 times. Default: 5 seconds (about 30 seconds).
   */
  mergeableWaitMs?: number;
  token: string;
  apiOrigin?: string;
  fetchImpl?: typeof fetch;
}

export interface GitHubCommitMaterializer {
  /**
   * Produces the commit SHA and verified tree SHA on the isolated branch via Git Data API or trusted server Git push.
   * Never executes untrusted repository hooks or model code.
   */
  createIsolatedBranchCommit(input: {
    repository: string;
    branchName: string;
    baseCommit: string;
    patch: string;
    expectedTreeHash: string;
    title: string;
  }, signal: AbortSignal): Promise<{ commitSha: string; treeSha: string }>;
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);

export function createGitHubDraftPrPort(
  config: GitHubDraftPrClientConfig,
  materializer: GitHubCommitMaterializer,
): GitHubDraftPrPort {
  if (!config.token || !config.token.trim()) {
    throw new Error('GitHub Draft PR token is required');
  }
  const apiOrigin = (config.apiOrigin ?? 'https://api.github.com').replace(/\/+$/, '');
  if (!/^https:\/\/api\.github\.com$/.test(apiOrigin) && !/^https:\/\//.test(apiOrigin)) {
    throw new Error('GitHub Draft PR client requires HTTPS apiOrigin');
  }
  const fetchImpl = config.fetchImpl ?? fetch;

  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${config.token}`,
    'content-type': 'application/json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'project-hivemind-draft-pr-publisher',
  };
  return {
    async mergePullRequest(request, signal) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(request.repository)) throw new Error('Invalid GitHub repository format');
      if (!Number.isSafeInteger(request.prNumber) || request.prNumber < 1) throw new Error('Invalid pull request number');
      if (!/^[a-f0-9]{40}$/i.test(request.expectedHeadSha)) throw new Error('Invalid expected head SHA');
      const timeout = () => AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      const prUrl = `${apiOrigin}/repos/${request.repository}/pulls/${request.prNumber}`;
      const pr = await fetchImpl(prUrl, { headers, redirect: 'error', signal: timeout() });
      if (!pr.ok) throw new Error(`GitHub pull request lookup failed with HTTP ${pr.status}`);
      const data = (await pr.json()) as { node_id?: string; draft?: boolean; state?: string; head?: { sha?: string }; mergeable_state?: string };
      if (data.state !== 'open') throw new Error('Pull request is not open');
      if ((data.head?.sha ?? '').toLowerCase() !== request.expectedHeadSha.toLowerCase()) throw new Error('Pull request head moved after verification');
      if (data.mergeable_state === 'dirty' || data.mergeable_state === 'behind') throw new MergeConflictError();
      // GitHub sometimes fails these calls for a moment (a GraphQL error with HTTP 200, a 5xx, or a 405 while
      // it is still computing mergeability). Each call is retried once; the reason GitHub gave is kept.
      const retryDelayMs = config.retryDelayMs ?? 3_000;
      const pause = () => new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
      const graphqlErrors = (body: unknown): string => {
        const errors = (body as { errors?: Array<{ message?: unknown; type?: unknown }> } | null)?.errors;
        if (!Array.isArray(errors) || !errors.length) return '';
        return errors.map((e) => [e?.type, e?.message].filter((v) => typeof v === 'string').join(': ')).join('; ').slice(0, 300);
      };
      if (data.draft) {
        let detail = '';
        let ok = false;
        for (let attempt = 1; attempt <= 2 && !ok; attempt += 1) {
          if (attempt === 2) await pause();
          const ready = await fetchImpl(`${apiOrigin}/graphql`, {
            method: 'POST',
            headers,
            redirect: 'error',
            body: JSON.stringify({ query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }', variables: { id: data.node_id } }),
            signal: timeout(),
          });
          const readyBody = (await ready.json().catch(() => null)) as { data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } }; errors?: unknown } | null;
          ok = ready.ok && !readyBody?.errors && readyBody?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false;
          if (!ok) detail = `HTTP ${ready.status}${graphqlErrors(readyBody) ? `: ${graphqlErrors(readyBody)}` : ''}`;
        }
        if (!ok) throw new Error(`GitHub could not mark the pull request ready (${detail})`);
      }
      let mergedBody: { merged?: boolean; sha?: string; message?: string } | null = null;
      let mergeStatus = 0;
      const mergeableWaitMs = config.mergeableWaitMs ?? 5_000;
      const mergeableState = async (): Promise<string | undefined> => {
        const again = await fetchImpl(prUrl, { headers, redirect: 'error', signal: timeout() }).catch(() => null);
        return again?.ok ? ((await again.json().catch(() => null)) as { mergeable_state?: string } | null)?.mergeable_state : undefined;
      };
      let retried = false;
      let unknownWaits = 0;
      for (;;) {
        const merged = await fetchImpl(`${prUrl}/merge`, {
          method: 'PUT',
          headers,
          redirect: 'error',
          body: JSON.stringify({ sha: request.expectedHeadSha, merge_method: 'squash', commit_title: request.title.slice(0, 200) }),
          signal: timeout(),
        });
        mergeStatus = merged.status;
        mergedBody = (await merged.json().catch(() => null)) as { merged?: boolean; sha?: string; message?: string } | null;
        if (merged.ok) break;
        if (mergeStatus === 405 || mergeStatus === 409) {
          // GitHub answers 405/409 for several reasons; treat base-branch conflicts and behind-base states as MergeConflictError.
          // Right after the PR leaves draft, GitHub may still be computing mergeability; wait for it.
          const state = await mergeableState();
          if (state === 'dirty' || state === 'behind') throw new MergeConflictError();
          if (state === 'unknown' && unknownWaits < 6) {
            unknownWaits += 1;
            await new Promise<void>((resolve) => setTimeout(resolve, mergeableWaitMs));
            continue;
          }
        }
        if (!retried && (mergeStatus >= 500 || mergeStatus === 405)) {
          retried = true;
          await pause();
          continue;
        }
        if ((mergeStatus === 405 || mergeStatus === 409) && typeof mergedBody?.message === 'string' && /merge conflict|base branch was modified/i.test(mergedBody.message)) {
          throw new MergeConflictError(`The pull request conflicts with its base branch (${mergedBody.message.slice(0, 120)})`);
        }
        break;
      }
      if (mergeStatus < 200 || mergeStatus >= 300 || mergedBody?.merged !== true || !/^[a-f0-9]{40}$/i.test(mergedBody.sha ?? '')) {
        const why = typeof mergedBody?.message === 'string' ? `: ${mergedBody.message.slice(0, 200)}` : '';
        throw new Error(`GitHub merge failed with HTTP ${mergeStatus}${why}`);
      }
      return { mergeCommitSha: mergedBody.sha!.toLowerCase() };
    },

    async closePullRequest(request, signal) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(request.repository)) throw new Error('Invalid GitHub repository format');
      if (!Number.isSafeInteger(request.prNumber) || request.prNumber < 1) throw new Error('Invalid pull request number');
      if (!/^[A-Za-z0-9._/-]+$/.test(request.branchName) || request.branchName.includes('..')) throw new Error('Invalid branch name');
      const timeout = () => AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      if (request.comment?.trim()) {
        await fetchImpl(`${apiOrigin}/repos/${request.repository}/issues/${request.prNumber}/comments`, {
          method: 'POST',
          headers,
          redirect: 'error',
          body: JSON.stringify({ body: request.comment.trim().slice(0, 4000) }),
          signal: timeout(),
        }).catch(() => null);
      }
      const closed = await fetchImpl(`${apiOrigin}/repos/${request.repository}/pulls/${request.prNumber}`, {
        method: 'PATCH',
        headers,
        redirect: 'error',
        body: JSON.stringify({ state: 'closed' }),
        signal: timeout(),
      });
      if (!closed.ok) throw new Error(`GitHub could not close the pull request (HTTP ${closed.status})`);
      const ref = request.branchName.split('/').map(encodeURIComponent).join('/');
      const deleted = await fetchImpl(`${apiOrigin}/repos/${request.repository}/git/refs/heads/${ref}`, { method: 'DELETE', headers, redirect: 'error', signal: timeout() });
      // 422 means the branch is already gone.
      if (!deleted.ok && deleted.status !== 422) throw new Error(`GitHub could not delete the branch (HTTP ${deleted.status})`);
    },

    async publishDraftPr(request: GitHubDraftPrRequest, signal: AbortSignal): Promise<GitHubDraftPrResponse> {
      if (request.draft !== true) {
        throw new Error('Refusing non-draft pull request creation');
      }
      if (
        PROTECTED_BRANCHES.has(request.branchName) ||
        request.branchName === request.baseBranch ||
        !request.branchName.includes('/')
      ) {
        throw new Error('Refusing to publish to protected or non-isolated branch');
      }
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(request.repository)) {
        throw new Error('Invalid GitHub repository format');
      }

      const materialized = await materializer.createIsolatedBranchCommit(
        {
          repository: request.repository,
          branchName: request.branchName,
          baseCommit: request.baseCommit,
          patch: request.patch,
          expectedTreeHash: request.expectedTreeHash,
          title: request.title,
        },
        signal,
      );
      if (materialized.treeSha.toLowerCase() !== request.expectedTreeHash.toLowerCase()) {
        throw new Error('Materialized branch commit treeSha does not match expectedTreeHash');
      }

      const response = await fetchImpl(`${apiOrigin}/repos/${request.repository}/pulls`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'project-hivemind-draft-pr-publisher',
        },
        body: JSON.stringify({
          title: request.title,
          body: request.body,
          head: request.branchName,
          base: request.baseBranch,
          draft: true,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });

      if (!response.ok) {
        throw new Error(`GitHub Draft PR creation failed with HTTP ${response.status}`);
      }
      const data = (await response.json()) as {
        number?: number;
        html_url?: string;
        draft?: boolean;
        head?: { sha?: string };
      };
      if (
        data.draft !== true ||
        typeof data.number !== 'number' ||
        typeof data.html_url !== 'string' ||
        !data.html_url.startsWith(`https://github.com/${request.repository}/pull/`)
      ) {
        throw new Error('GitHub response did not confirm a valid Draft PR');
      }
      return {
        commitSha: (data.head?.sha ?? materialized.commitSha).toLowerCase(),
        prTreeHash: materialized.treeSha.toLowerCase(),
        prNumber: data.number,
        prUrl: data.html_url,
      };
    },
  };
}
