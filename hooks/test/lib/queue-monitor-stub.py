"""Stand-in for the monitor's queue routes in the session-side bats suites.

Binds 127.0.0.1 on an OS-chosen port, writes the port to argv[1], appends one JSON line per
request (method, path, headers, body, arrival time) to argv[2], and answers with the status and body held in
argv[3] (first line the status, the rest the body) → a test sets the reply per row.
A request is logged only after its reply is read → a reply set once its line shows reaches later requests and held ones.
A file `<argv[3]>.<n>` answers the n-th request instead (1-based) → a test sets a reply sequence.
A status line of `hang` holds the request open past every client timeout; `<status> <seconds>` answers after that delay.
`<status> hold` keeps a request that wishes for a hold (query holdS=<seconds>) open until the reply file holds another
status line or that time is over, and answers any other request at once; each held request's end goes to `<argv[2]>.held`.
"""

import itertools
import json
import os
import re
import select
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler
from socketserver import TCPServer

PORT_FILE, LOG_FILE, REPLY_FILE = sys.argv[1], sys.argv[2], sys.argv[3]
request_numbers = itertools.count(1)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.answer(b"")

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        self.answer(self.rfile.read(length))

    def answer(self, body):
        number = next(request_numbers)
        record = {
            "method": self.command,
            "path": self.path,
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "body": body.decode("utf-8", "replace"),
            "at": time.time(),
        }
        sequenced = f"{REPLY_FILE}.{number}"
        reply_file = sequenced if os.path.exists(sequenced) else REPLY_FILE
        status, payload = read_reply(reply_file)
        with open(LOG_FILE, "a", encoding="utf-8") as log:
            log.write(json.dumps(record) + "\n")
        wish = re.search(r"[?&]holdS=(\d+)", self.path)
        if status.endswith(" hold") and wish:
            status, payload = self.hold(reply_file, float(wish[1]), record)
            if not status:
                return
        status = status.removesuffix(" hold")
        if status == "hang":
            time.sleep(30)
            return
        status, _, delay = status.partition(" ")
        if delay:
            time.sleep(float(delay))
        encoded = payload.encode("utf-8")
        self.send_response(int(status))
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def hold(self, reply_file, seconds, record):
        """The reply once it no longer says hold or the time is over; an empty status once the caller has left."""
        end = time.time() + seconds
        ended_by = "time"
        status, payload = read_reply(reply_file)
        while status.endswith(" hold") and time.time() < end:
            if select.select([self.connection], [], [], 0.02)[0]:
                ended_by, status = "caller", ""
                break
            status, payload = read_reply(reply_file)
        if status and not status.endswith(" hold"):
            ended_by = "reply"
        with open(LOG_FILE + ".held", "a", encoding="utf-8") as log:
            log.write(json.dumps({"by": ended_by, "body": record["body"], "at": time.time()}) + "\n")
        return status, payload

    def log_message(self, *_args):
        pass


def read_reply(path):
    """The status line and the body; a file caught between its truncation and its write is read again."""
    while True:
        with open(path, encoding="utf-8") as reply:
            status, _, payload = reply.read().partition("\n")
        if status:
            return status, payload
        time.sleep(0.005)


class Server(TCPServer):
    """One request after the other, but a wish for a hold on a thread of its own → it keeps no other request waiting."""

    def process_request(self, request, client_address):
        if b"holdS=" not in request.recv(512, socket.MSG_PEEK):
            super().process_request(request, client_address)
            return
        threading.Thread(target=super().process_request, args=(request, client_address), daemon=True).start()


# not HTTPServer: its bind looks up the name of 127.0.0.1, and a host with no answer for it blocks there for seconds
server = Server(("127.0.0.1", 0), Handler)
with open(PORT_FILE + ".tmp", "w", encoding="utf-8") as port_file:
    port_file.write(str(server.server_address[1]))
# rename → a reader never sees a half-written port
os.replace(PORT_FILE + ".tmp", PORT_FILE)
server.serve_forever()
