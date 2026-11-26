"""Development-only email webhook contract mock; never sends email or logs tokens."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EXPECTED_TOKEN = os.environ.get("MOCK_EMAIL_TOKEN", "local-dev-token")
PORT = int(os.environ.get("PORT", "8025"))

class Handler(BaseHTTPRequestHandler):
    server_version = "JobPilotEmailMock/1.0"

    def log_message(self, _format, *_args):
        return

    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"status":"ok","mode":"mock","delivery":"disabled"}')

    def do_POST(self):
        if self.path != "/email":
            self.send_error(404)
            return
        if self.headers.get("Authorization") != f"Bearer {EXPECTED_TOKEN}":
            self.send_error(401)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size < 2 or size > 65536:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict) or not {"to", "template", "token", "expiresAt"} <= payload.keys():
                self.send_error(400)
                return
        except (ValueError, json.JSONDecodeError):
            self.send_error(400)
            return
        self.send_response(202)
        self.send_header("Content-Length", "0")
        self.end_headers()

if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
