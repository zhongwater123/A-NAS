"""A stand-in for llama-server in the tests of LlamaReader.

It listens where --host says, a UNIX socket, answers /health, and streams a
fixed answer to /v1/chat/completions the way llama-server does, with each
token's log probability. Environment variables shape it:

- FAKE_LLAMA_RECORD: a file for the command line, the last request's body and the process ID;
- FAKE_LLAMA_DELAY: seconds to wait before answering, as the image's encoding does;
- FAKE_LLAMA_STATUS: answer with this HTTP status instead;
- FAKE_LLAMA_REPEAT: answer the same piece this many times;
- FAKE_LLAMA_PIECE: that piece, 回单 unless given;
- FAKE_LLAMA_PIECE_DELAY: seconds between the answer's pieces;
- FAKE_LLAMA_ANSWERS: a JSON list of answers, one whole piece for each request in turn, the last for the rest;
- FAKE_LLAMA_ERROR: after the answer, report this error in the stream and end it without a finish reason,
  as llama-server does when it fails mid-answer;
- FAKE_LLAMA_NO_FINISH: end the stream without a finish reason;
- FAKE_LLAMA_START_DELAY: seconds to wait before listening, as on a slow model load;
- FAKE_LLAMA_EXIT: exit at once with this code, as on a model that does not load.

An image can shape its own answer too, so that one server can meet several
fates: CUT breaks the answer off inside an event, DIE ends the server in the
middle of it, and STALL never answers, as while the image is encoded.
"""

import base64
import http.server
import json
import os
import socketserver
import sys
import time

ANSWER = ["第一行", "\n", "第二行"]
CUT, DIE, STALL = b"fake:cut", b"fake:die", b"fake:stall"
# Requests answered so far, for FAKE_LLAMA_ANSWERS.
answered = 0


def asked_image(body):
    """The first image of a request, or None."""
    for message in body["messages"]:
        for part in message["content"] if isinstance(message["content"], list) else ():
            if part["type"] == "image_url":
                return base64.b64decode(part["image_url"]["url"].partition(",")[2])
    return None


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def address_string(self):
        return "unix"

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status": "ok"}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        record = os.environ.get("FAKE_LLAMA_RECORD")
        if record:
            with open(record, "w", encoding="utf-8") as file:
                json.dump({"argv": sys.argv[1:], "body": body, "pid": os.getpid()}, file, ensure_ascii=False)
        status = int(os.environ.get("FAKE_LLAMA_STATUS", "200"))
        if status != 200:
            self.send_error(status, "image could not be decoded")
            return
        time.sleep(float(os.environ.get("FAKE_LLAMA_DELAY", "0")))
        image = asked_image(body)
        if image == STALL:
            time.sleep(60)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if image in (CUT, DIE):
            self.wfile.write(b'data: {"choices": [{"delta": {"content": "partial"}}]}\n\ndata: {"choices": [{"del')
            self.wfile.flush()
            if image == DIE:
                os._exit(137)
            return
        global answered  # one server process, one request at a time
        repeat = int(os.environ.get("FAKE_LLAMA_REPEAT", "0"))
        pause = float(os.environ.get("FAKE_LLAMA_PIECE_DELAY", "0"))
        pieces = [os.environ.get("FAKE_LLAMA_PIECE", "回单")] * repeat if repeat else ANSWER
        answers = json.loads(os.environ.get("FAKE_LLAMA_ANSWERS", "[]"))
        if answers:
            pieces = [answers[min(answered, len(answers) - 1)]]
        answered += 1
        try:
            for piece in pieces:
                event = {"choices": [{"delta": {"content": piece}, "finish_reason": None,
                                      "logprobs": {"content": [{"token": piece, "logprob": -0.01}]}}]}
                self.wfile.write(b"data: " + json.dumps(event, ensure_ascii=False).encode() + b"\n\n")
                self.wfile.flush()
                time.sleep(pause)
            error = os.environ.get("FAKE_LLAMA_ERROR")
            if error:
                event = {"error": {"code": 500, "message": error, "type": "server_error"}}
                self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
            elif not os.environ.get("FAKE_LLAMA_NO_FINISH"):
                finish = os.environ.get("FAKE_LLAMA_FINISH", "stop")
                event = {"choices": [{"delta": {}, "finish_reason": finish}]}
                self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
                if body.get("stream_options", {}).get("include_usage"):
                    event = {"choices": [], "usage": {"prompt_tokens": int(os.environ.get("FAKE_LLAMA_PROMPT_TOKENS", "0"))}}
                    self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
                self.wfile.write(b"data: [DONE]\n\n")
        except BrokenPipeError:
            pass  # the client hung up, which llama-server notices between tokens


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def main():
    code = os.environ.get("FAKE_LLAMA_EXIT")
    if code:
        print("failed to load the model", flush=True)
        sys.exit(int(code))
    time.sleep(float(os.environ.get("FAKE_LLAMA_START_DELAY", "0")))
    with Server(sys.argv[sys.argv.index("--host") + 1], Handler) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
