"""What the tests of the assistant's own scripts share: running a script as a module, and the service behind its socket."""

import importlib.util
import json
import os
import socketserver
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest.mock import patch

ASSISTANT = Path(__file__).resolve().parents[1] / "assistant"
# The scripts import what they share from their own folder.
sys.path.insert(0, str(ASSISTANT))


def execute(source):
    spec = importlib.util.spec_from_file_location(source.stem.replace("-", "_"), source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Service:
    """The service behind a module's Unix socket, whose path the module has in attribute; nobody serves it at first."""

    def __init__(self, case, module, attribute):
        self.case, self.module, self.received = case, module, []
        self.path = os.path.join(case.enterContext(tempfile.TemporaryDirectory()), "service.sock")
        case.enterContext(patch.object(module, attribute, self.path))

    def serve(self, status, body=None):
        """Answers each call so. Without a status it goes away once it has read the call."""
        received = self.received

        class Handler(BaseHTTPRequestHandler):
            wbufsize = -1  # Head and body at once: some callers read no further than the status.

            def do_POST(self):
                received.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                if status is not None:
                    self.send_response(status)
                    self.end_headers()
                    self.wfile.write(body if isinstance(body, bytes) else json.dumps(body).encode())

            def log_message(self, *_):
                pass

        server = socketserver.UnixStreamServer(self.path, Handler)
        self.case.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.case.addCleanup(server.shutdown)
