"""The conversation and an auxiliary call made outside a turn both go to the model gateway.

The managed config's model.base_url is ${DEEPSEEK_BASE_URL}, set in anas-assistant@.service.
Hermes's auxiliary calls with no live main runtime bound (compression, titles, the curator) do
not read model.base_url: under provider: deepseek they read DEEPSEEK_BASE_URL themselves
(agent/auxiliary_client.py _resolve_api_key_branch). A Hermes upgrade that renames the variable
or changes the order of resolution would send them to api.deepseek.com, which the sandbox cannot
reach, so it must fail here. Resolves a client the way Hermes does and sends nothing. Runs in the
sandbox from probe.sh with the runtime's Python and the unit's environment; exits 1 and names
what is wrong.
"""
import logging
import sys
from urllib.parse import urlsplit

sys.path.insert(0, "/opt/a-nas/assistant-runtimes/spike/src")
logging.disable(logging.WARNING)

from agent import auxiliary_client
from hermes_cli.config import load_config

GATEWAY = "127.0.0.1:18001"  # host and port of DEEPSEEK_BASE_URL in the unit

problems = []
model = load_config().get("model") or {}
if urlsplit(str(model.get("base_url") or "")).netloc != GATEWAY:
    problems.append(f"model.base_url is {model.get('base_url')!r}, not the gateway {GATEWAY}")

auxiliary_client.clear_runtime_main()  # as outside a turn: no main runtime bound
try:
    client, name = auxiliary_client.get_text_auxiliary_client("compression")
except Exception as exc:  # noqa: BLE001  any failure fails the check
    client, name = None, f"{type(exc).__name__}: {exc}"
aux = str(getattr(client, "base_url", "") or "")
if client is None:
    problems.append(f"no client for compression outside a turn ({name})")
elif urlsplit(aux).netloc != GATEWAY:
    problems.append(f"compression outside a turn goes to {aux!r}, not the gateway {GATEWAY}")

for problem in problems:
    print(problem)
print(f"model.base_url {model.get('base_url')}; compression outside a turn {aux or '-'}")
sys.exit(1 if problems else 0)
