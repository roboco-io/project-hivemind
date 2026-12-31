"""Rotate one provider in the HIVEMIND worker credential bundle."""
import argparse
import getpass
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid

SECRET = "hivemind-runtime/model-subscription-auth"
AGY_TOKEN_REL = Path(".gemini") / "antigravity-cli" / "antigravity-oauth-token-unified"
AGY_LOGIN_DOCKER_CMD = (
    'set -eu; '
    'if command -v agy >/dev/null 2>&1; then exec agy login --no-browser; fi; '
    'apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends ca-certificates curl tar gzip >/dev/null; '
    'curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin >/dev/null; '
    'exec /usr/local/bin/agy login --no-browser'
)


def _pick_agy_docker_image():
    explicit = os.environ.get("HIVEMIND_AGY_LOGIN_IMAGE", "").strip()
    if explicit:
        return explicit, False
    for candidate in ("hivemind-runtime-worker:latest",):
        probe = subprocess.run(["docker", "image", "inspect", candidate], capture_output=True)
        if probe.returncode == 0:
            return candidate, True
    return "node:24-slim", False


def login(provider):
    with tempfile.TemporaryDirectory(prefix="hivemind-login-") as directory:
        os.chmod(directory, 0o700)
        if provider == "codex":
            subprocess.run(["codex", "login", "-c", 'cli_auth_credentials_store="file"'],
                           env={**os.environ, "CODEX_HOME": directory}, check=True)
            auth = (Path(directory) / "auth.json").read_text()
            if not json.loads(auth).get("tokens", {}).get("refresh_token"):
                raise ValueError("Codex login did not return refreshable credentials")
            return {"authJson": auth}
        if provider == "agy":
            if not sys.stdin.isatty():
                raise ValueError("Antigravity (agy) login requires an interactive terminal")
            use_docker = (not sys.platform.startswith("linux")) or os.environ.get("HIVEMIND_AGY_LOGIN_USE_DOCKER") == "1"
            if use_docker:
                image, has_agy = _pick_agy_docker_image()
                mount_dir = os.path.realpath(directory)
                cmd = ["docker", "run", "--rm", "-it", "-v", f"{mount_dir}:/home/node", "-e", "HOME=/home/node"]
                if has_agy:
                    cmd += [image, "agy", "login", "--no-browser"]
                else:
                    cmd += ["-u", "0", image, "sh", "-c", AGY_LOGIN_DOCKER_CMD]
                subprocess.run(cmd, check=True)
            else:
                env = {**os.environ, "HOME": directory}
                env.pop("DBUS_SESSION_BUS_ADDRESS", None)
                subprocess.run(["agy", "login", "--no-browser"], env=env, check=True)
            token_path = Path(directory) / AGY_TOKEN_REL
            if not token_path.is_file():
                raise ValueError(f"Antigravity login did not create {AGY_TOKEN_REL}")
            auth = token_path.read_text()
            if not json.loads(auth).get("token", {}).get("refresh_token"):
                raise ValueError("Antigravity login did not return refreshable credentials")
            return {"oauthTokenJson": auth}
        if not sys.stdin.isatty():
            raise ValueError("Claude login requires an interactive terminal")
        subprocess.run(["claude", "setup-token"], env={**os.environ, "CLAUDE_CONFIG_DIR": directory}, check=True)
        token = getpass.getpass("Paste the generated Claude OAuth token (hidden): ").strip()
        if not token.startswith("sk-ant-oat") or any(c.isspace() for c in token):
            raise ValueError("Invalid Claude OAuth token")
        return {"oauthToken": token}


def aws(command, *args, payload=None):
    result = subprocess.run(["aws", "--profile", os.environ.get("AWS_PROFILE", "roboco"), "--region", os.environ.get("HIVEMIND_AWS_REGION", "ap-northeast-2"),
                             "secretsmanager", command, "--secret-id", SECRET, *args,
                             "--output", "json", "--no-cli-pager"],
                            input=payload, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"AWS {command} failed (exit {result.returncode})")
    return json.loads(result.stdout or "{}")


def rotate(provider, credentials, call=aws):
    previous = call("get-secret-value")
    bundle = json.loads(previous["SecretString"])
    current = bundle.get(provider, {})
    bundle[provider] = {**({"model": current["model"]} if "model" in current else {}), **credentials}
    stage = "hivemind-login-" + uuid.uuid4().hex
    version = call("put-secret-value", "--version-stages", stage, "--secret-string",
                   "file:///dev/stdin", payload=json.dumps(bundle))["VersionId"]
    try:
        # Only promote if the version used to construct the bundle is still current.
        call("update-secret-version-stage", "--version-stage", "AWSCURRENT", "--move-to-version-id",
             version, "--remove-from-version-id", previous["VersionId"])
        verified = call("get-secret-value", "--version-stage", "AWSCURRENT")
        if verified["VersionId"] != version or json.loads(verified["SecretString"]) != bundle:
            raise RuntimeError("Current secret verification failed")
    finally:
        call("update-secret-version-stage", "--version-stage", stage, "--remove-from-version-id", version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("provider", choices=["codex", "claude", "agy"])
    provider = parser.parse_args().provider
    try:
        rotate(provider, login(provider))
    except (ValueError, OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
    print(f"{provider}: shared worker credential updated and verified")
