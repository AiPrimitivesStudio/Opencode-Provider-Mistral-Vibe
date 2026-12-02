"""Sync the local Vibe credential stores into the GitHub Actions e2e secrets.

The optional e2e-accounts workflow stages the credential stores from the
VIBE_KEYRING_MAIN / VIBE_KEYRING_WORK repository secrets. Those secrets are
SNAPSHOTS - and Mistral's OIDC refresh tokens rotate on every use, so each
refresh on this machine invalidates the snapshot sitting in the secret. A
stale snapshot fails the e2e with the real error
"Platform credential is reauthentication_required" (the workflow's diagnostic
step surfaces it).

Run this right before dispatching the workflow, then dispatch immediately:
the run completes well within the access token's lifetime, so the runner
never needs to refresh - a refresh ON THE RUNNER would rotate the token away
from this machine and invalidate the local login.

Usage (no install; deps are injected by uv):
  uv run --with pynacl python scripts/update-e2e-secret.py         # main only
  uv run --with pynacl python scripts/update-e2e-secret.py --work  # + work

Token resolution: `gh auth token`, then git's credential helper, then
$GITHUB_TOKEN. The token must be able to read the repo public key and write
Actions secrets. The store contents are never printed, only the API results.
"""

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from nacl import encoding, public

REPO_DEFAULT = "AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe"
API = "https://api.github.com"
MAIN_STORE = Path.home() / ".vibe" / "file_keyring.json"
WORK_STORE = Path.home() / ".vibe" / "file_keyring.alpha.json"
STALE_MINUTES = 60


def gh_token() -> str | None:
    try:
        out = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True)
        return out.stdout.strip() or None
    except Exception:  # noqa: BLE001 - any failure (gh absent, not logged in) means: try the next token source
        return None


def git_credential_token() -> str | None:
    query = "protocol=https\nhost=github.com\n\n"
    try:
        out = subprocess.run(["git", "credential", "fill"], input=query, capture_output=True, text=True, check=True)
        for line in out.stdout.splitlines():
            if line.startswith("password="):
                return line[len("password=") :]
    except Exception:  # noqa: BLE001 - any helper failure means no token here: fall through to the next source
        return None
    return None


def resolve_token() -> str:
    for finder in (gh_token, git_credential_token):
        token = finder()
        if token:
            return token
    sys.exit("No GitHub token: install gh and run `gh auth login`, or set GITHUB_TOKEN.")


def api(token: str, method: str, path: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(
        API + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "e2e-secret-sync",
        },
    )
    try:
        with urllib.request.urlopen(request) as response:
            payload = response.read().decode()
            return {"status": response.status, "body": json.loads(payload) if payload else {}}
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")[:500]
        sys.exit(f"GitHub API {method} {path} failed: HTTP {error.code}: {detail}")
    except urllib.error.URLError as error:
        sys.exit(f"GitHub API {method} {path} failed: {error.reason}")


def sync(token: str, repo: str, secret: str, store: Path) -> None:
    if not store.is_file():
        sys.exit(f"credential store not found: {store}")
    age_minutes = (datetime.now(timezone.utc).timestamp() - store.stat().st_mtime) / 60
    if age_minutes > STALE_MINUTES:
        print(
            f"WARNING: {store.name} is {age_minutes:.0f} minutes old - the snapshot may already "
            "be rotated out. Use the account once locally first to refresh it, then re-run."
        )
    else:
        print(f"{store.name}: last written {age_minutes:.0f} minutes ago")

    key = api(token, "GET", f"/repos/{repo}/actions/secrets/public-key")
    sealed = public.SealedBox(public.PublicKey(key["body"]["key"].encode(), encoding.Base64Encoder()))
    encrypted = base64.b64encode(sealed.encrypt(store.read_bytes())).decode()
    result = api(
        token,
        "PUT",
        f"/repos/{repo}/actions/secrets/{secret}",
        {"encrypted_value": encrypted, "key_id": key["body"]["key_id"]},
    )
    print(f"{secret}: HTTP {result['status']} (secret updated; content never printed)")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", default=REPO_DEFAULT, help="owner/name (default: the plugin repo)")
    parser.add_argument("--work", action="store_true", help="also sync the work store to VIBE_KEYRING_WORK")
    args = parser.parse_args()

    token = os.environ.get("GITHUB_TOKEN") or resolve_token()
    sync(token, args.repo, "VIBE_KEYRING_MAIN", MAIN_STORE)
    if args.work:
        sync(token, args.repo, "VIBE_KEYRING_WORK", WORK_STORE)
    print("Dispatch the e2e workflow NOW - the fresh access token is what keeps the runner from refreshing.")


if __name__ == "__main__":
    main()
