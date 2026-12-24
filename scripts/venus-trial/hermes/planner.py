"""Run the pinned planner for the single account bound to this isolated trial."""

import importlib.util
import json
import os
import secrets
import time
from pathlib import Path
from types import SimpleNamespace

from plugins.dashboard_auth.basic import hash_password
from ruamel.yaml import YAML


def load_planner():
    spec = importlib.util.spec_from_file_location("videocut_planner", "/planner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def active_user(planner):
    try:
        status, _, body = planner.request(planner.VIDEOCUT, "GET", "/v1/account", timeout=5)
        if status == 200:
            user = json.loads(body)
            name = user.get("username") if isinstance(user, dict) else None
            if isinstance(name, str) and planner.ACCOUNT.fullmatch(name):
                return name
    except (ValueError, planner.Unreachable):
        pass
    return None


def prepare_login(planner, name):
    # The account binding survives restarts. Never hand an old member's
    # Hermes home and sessions over to another account.
    binding = Path("/state/member")
    if not binding.exists():
        with binding.open("x") as file:
            file.write(name)
    if binding.read_text() != name:
        raise SystemExit("A different account needs a fresh isolated trial")
    ready = Path("/login/ready")
    if ready.exists():
        if ready.read_text() != name or not planner.secret(name):
            raise SystemExit("Incomplete trial identity")
        return
    password = secrets.token_hex(32)
    token = Path(planner.TOKENS) / f"{name}.env"
    token.write_text(planner.LOGIN_LINE + password + "\n")
    yaml = YAML(typ="safe")
    policy = yaml.load(Path("/managed/config.yaml"))
    if set(policy["mcp_servers"]) != {"videocut"}:
        raise SystemExit("Unexpected planning tools")
    config = {
        "skills": {"external_dirs": policy["skills"]["external_dirs"]},
        "mcp_servers": policy["mcp_servers"],
        "dashboard": {"basic_auth": {"username": name, "password_hash": hash_password(password)}},
    }
    # config.yaml is a read-only file mount in the other container. Keep
    # its inode in place and publish readiness only after the write.
    with Path("/login/config.yaml").open("w") as config_file:
        yaml.dump(config, config_file)
    temp = ready.with_suffix(".new")
    temp.write_text(name)
    temp.replace(ready)


def main():
    os.umask(0o077)
    planner = load_planner()
    while not (name := active_user(planner)):
        time.sleep(planner.INTERVAL)
    prepare_login(planner, name)
    sockets = Path(planner.PLAN_SOCKETS)
    rounds = Path(planner.ROUNDS)
    sockets.mkdir(exist_ok=True)
    rounds.mkdir(exist_ok=True)
    (sockets / f"{name}.sock").symlink_to("/bridge/plan.sock")
    (rounds / name).symlink_to("/round", target_is_directory=True)

    # User records come from the trial's authenticated product service.
    # The shared round directory is private to this planner and this single
    # sandbox. The files require the service GID, not a host member GID.
    def member(account):
        if account != name:
            raise KeyError(account)
        return SimpleNamespace(pw_gid=os.getgid())

    planner.pwd = SimpleNamespace(getpwnam=member)
    planner.active_account = lambda account: account == name and active_user(planner) == name
    while not (sockets / f"{name}.sock").is_socket():
        time.sleep(1)
    print("Trial planner ready", flush=True)
    planner.main()


if __name__ == "__main__":
    main()
