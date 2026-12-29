"""A stand-in for llama-server, for the tests that need a real child process of the Worker.

It listens where --host says, a UNIX socket, answers /health, and streams
"server <its process ID>" to /v1/chat/completions the way llama-server does.
An image can ask for another fate: DIE ends the server in the middle of its
answer, and STALL never gets one, as while the image is encoded; the FIFO that
FAKE_LLAMA_STALLED names then tells that the request has arrived.
With FAKE_LLAMA_EXIT it exits at once with that code, as on a model that does not load.
"""

import base64
import http.server
import json
import os
import signal
import socketserver
import sys

DIE, STALL = b"fake:die", b"fake:stall"


class Handler(http.server.BaseHTTPRequestHandler):
    def address_string(self):
        return "unix"

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        self.send_response(200 if self.path == "/health" else 404)
        self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        image = base64.b64decode(body["messages"][0]["content"][0]["image_url"]["url"].partition(",")[2])
        if image == STALL:
            with open(os.environ["FAKE_LLAMA_STALLED"], "w", encoding="utf-8") as arrived:
                arrived.write("arrived")
            signal.pause()
        self.send_response(200)
        self.end_headers()
        self.event({"content": "server "})
        if image == DIE:
            self.wfile.write(b'data: {"choices": [{"del')
            os._exit(137)
        self.event({"content": str(os.getpid())})
        self.event({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")

    def event(self, delta, finish=None):
        event = {"choices": [{"delta": delta, "finish_reason": finish}]}
        self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")


def main():
    code = os.environ.get("FAKE_LLAMA_EXIT")
    if code:
        print("failed to load the model", flush=True)
        sys.exit(int(code))
    with socketserver.UnixStreamServer(sys.argv[sys.argv.index("--host") + 1], Handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
