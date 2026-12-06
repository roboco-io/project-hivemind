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


def login(provider):
    with tempfile.TemporaryDirectory(prefix="hivemind-login-") as directory:
        if provider == "codex":
            subprocess.run(["codex", "login", "-c", 'cli_auth_credentials_store="file"'],
                           env={**os.environ, "CODEX_HOME": directory}, check=True)
            auth = (Path(directory) / "auth.json").read_text()
            if not json.loads(auth).get("tokens", {}).get("refresh_token"):
                raise ValueError("Codex login did not return refreshable credentials")
            return {"authJson": auth}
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
    parser.add_argument("provider", choices=["codex", "claude"])
    provider = parser.parse_args().provider
    try:
        rotate(provider, login(provider))
    except (ValueError, OSError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
    print(f"{provider}: shared worker credential updated and verified")
