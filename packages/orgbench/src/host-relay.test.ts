import { spawnSync } from "node:child_process"

import { expect, it } from "vitest"

/*
 * The relay of a Linux host (`runner/host_relay.py`, CTX-2118), run with
 * python3: the Unix socket in the folder of the MCP proxy leads to the
 * backend on 127.0.0.1.
 */

const BENCH = new URL("../runner/", import.meta.url).pathname

it("carries a request and its answer between a Unix socket and the backend, and closes a connection with no backend", () => {
  const script = `import contextlib, http.server, socket, sys, tempfile, threading
sys.path.insert(0, sys.argv[1])
import host_relay

class Backend(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body.upper() * 50000)
    def log_message(self, *args):
        pass

def ask(port):
    with tempfile.TemporaryDirectory(dir="/tmp") as folder, host_relay.Relay(folder + "/s", port) as relay:
        threading.Thread(target=relay.serve_forever, daemon=True).start()
        client = socket.socket(socket.AF_UNIX)
        client.settimeout(10)
        client.connect(folder + "/s")
        answer = b""
        # A close before the relay reads the request resets the connection: the proxy handles it as an end with no answer.
        with contextlib.suppress(ConnectionError):
            client.sendall(b"POST /mcp HTTP/1.0\\r\\ncontent-length: 4\\r\\n\\r\\nping")
            while data := client.recv(65536):
                answer += data
        relay.shutdown()
        return answer

backend = http.server.HTTPServer(("127.0.0.1", 0), Backend)
threading.Thread(target=backend.serve_forever, daemon=True).start()
answer = ask(backend.server_port)
print(answer.split()[1].decode(), answer.count(b"PING"))
backend.shutdown()
backend.server_close()
print(len(ask(backend.server_port)))`
  const { stdout, stderr } = spawnSync("python3", ["-c", script, BENCH], {
    encoding: "utf8",
    timeout: 30_000,
  })
  expect(stderr).toBe("")
  expect(stdout.trim().split("\n")).toEqual(["200 50000", "0"])
})
