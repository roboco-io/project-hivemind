import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { materializeProviderAuth, redactWorkerOutput } from '../apps/worker/src/aws-worker-auth.js';

test('materializeProviderAuth isolates codex/claude credentials with 0700/0600 modes, rejects unsupported providers, redacts secrets, and cleans up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hivemind-worker-auth-'));
  try {
    const codexSecret = JSON.stringify({
      codex: {
        authJson: JSON.stringify({ tokens: { access_token: 'codex-access-secret-token-123456', refresh_token: 'codex-refresh-secret-token-654321' } }),
        model: 'gpt-5.4-mini',
      },
      claude: {
        oauthToken: 'claude-oauth-secret-token-987654',
        model: 'claude-sonnet-4-5',
      },
    });

    const codexAuth = await materializeProviderAuth('codex', codexSecret, root);
    assert.ok(codexAuth.env.CODEX_HOME);
    assert.equal(codexAuth.model, 'gpt-5.4-mini');
    const authFile = join(codexAuth.env.CODEX_HOME!, 'auth.json');
    assert.equal(statSync(codexAuth.env.CODEX_HOME!).mode & 0o777, 0o700);
    assert.equal(statSync(authFile).mode & 0o777, 0o600);
    assert.match(readFileSync(authFile, 'utf8'), /codex-access-secret-token-123456/);

    const scrubbed = redactWorkerOutput(
      'Failed using codex-access-secret-token-123456 and Bearer something-secret',
      codexAuth.redactSecrets,
    );
    assert.ok(!scrubbed.includes('codex-access-secret-token-123456'));
    assert.ok(!scrubbed.includes('something-secret'));

    await codexAuth.cleanup();
    assert.equal(existsSync(codexAuth.env.CODEX_HOME!), false);

    const claudeAuth = await materializeProviderAuth('claude', codexSecret, root);
    assert.equal(claudeAuth.env.CLAUDE_CODE_OAUTH_TOKEN, 'claude-oauth-secret-token-987654');
    assert.equal(claudeAuth.model, 'claude-sonnet-4-5');
    await claudeAuth.cleanup();
    assert.equal(existsSync(claudeAuth.env.CLAUDE_CONFIG_DIR!), false);

    // Antigravity (agy) materializes both the unified OAuth token JSON and 0-byte -session marker with 0700/0600 modes.
    const agyBundle = JSON.stringify({
      agy: {
        oauthTokenJson: JSON.stringify({
          token: {
            access_token: 'ya29.agy-access-secret-token-123456',
            token_type: 'Bearer',
            refresh_token: '1//0eAgyRefreshSecretToken654321',
            expiry: '2026-12-31T00:00:00Z',
          },
          unified: true,
        }),
        model: 'gemini-3-pro',
      },
    });
    const agyAuth = await materializeProviderAuth('agy', agyBundle, root);
    assert.ok(agyAuth.env.HOME);
    assert.equal(agyAuth.env.USERPROFILE, agyAuth.env.HOME);
    assert.equal(agyAuth.model, 'gemini-3-pro');
    const agyCliDir = join(agyAuth.env.HOME!, '.gemini', 'antigravity-cli');
    const agyTokenFile = join(agyCliDir, 'antigravity-oauth-token-unified');
    const agySessionFile = join(agyCliDir, 'antigravity-oauth-token-unified-session');
    assert.equal(statSync(agyAuth.env.HOME!).mode & 0o777, 0o700);
    assert.equal(statSync(agyCliDir).mode & 0o777, 0o700);
    assert.equal(statSync(agyTokenFile).mode & 0o777, 0o600);
    assert.equal(statSync(agySessionFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(agySessionFile, 'utf8'), '');
    assert.match(readFileSync(agyTokenFile, 'utf8'), /ya29\.agy-access-secret-token-123456/);

    const agyScrubbed = redactWorkerOutput(
      'err ya29.agy-access-secret-token-123456 and 1//0eAgyRefreshSecretToken654321',
      agyAuth.redactSecrets,
    );
    assert.ok(!agyScrubbed.includes('ya29.agy-access-secret-token-123456'));
    assert.ok(!agyScrubbed.includes('1//0eAgyRefreshSecretToken654321'));

    await agyAuth.cleanup();
    assert.equal(existsSync(agyAuth.env.HOME!), false);

    await assert.rejects(
      () => materializeProviderAuth('agy', JSON.stringify({ agy: { oauthTokenJson: '{}' } }), root),
      /refresh_token/,
    );
    await assert.rejects(
      () => materializeProviderAuth('agy', JSON.stringify({ agy: { oauthTokenJson: 'not-json' } }), root),
      /valid JSON/,
    );

    // Explicitly rejects gemini or arbitrary providers inside secret payload.
    await assert.rejects(
      () => materializeProviderAuth('codex', JSON.stringify({ gemini: { oauthToken: 'forbidden' } }), root),
      /Unsupported provider/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
