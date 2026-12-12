"""The way from the MCP proxy of a trial to a backend on 127.0.0.1 of a Linux host.

Docker Desktop (and Colima) give a container the loopback address of the host
as host.docker.internal. A Docker engine on Linux does not. A backend on the
address of the Docker bridge would be open to each container, and to a
neighbor on the network that routes to that address. So the backend stays on
127.0.0.1, and for the time of a run a Unix socket in the folder of the proxy
(/out of mcp-proxy.yaml) leads to it.
"""

import contextlib
import functools
import os
import socket
import socketserver
import subprocess
import sys
import threading
from urllib.parse import urlsplit

SOCKET = "host.sock"


def copy(source, target):
    with contextlib.suppress(OSError):
        while data := source.recv(65536):
            target.sendall(data)
    with contextlib.suppress(OSError):
        target.shutdown(socket.SHUT_WR)


class Relay(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, port):
        self.port = port
        super().__init__(path, Connection)


class Connection(socketserver.BaseRequestHandler):
    def handle(self):
        # With no backend, the proxy gets a closed connection: it reports the error.
        with contextlib.suppress(ConnectionRefusedError), socket.create_connection(("127.0.0.1", self.server.port)) as backend:
            answer = threading.Thread(target=copy, args=(backend, self.request), daemon=True)
            answer.start()
            copy(self.request, backend)
            answer.join()


@functools.cache
def linux_engine():
    if sys.platform != "linux":
        return False
    return subprocess.run(["docker", "info", "--format", "{{.OperatingSystem}}"], capture_output=True, text=True, check=True).stdout.strip() != "Docker Desktop"


@contextlib.contextmanager
def relay(url, folder):
    """While the block runs, `folder` holds the socket to the server `url`, when its container needs one."""
    target = urlsplit(url or "")
    if target.hostname != "host.docker.internal" or not linux_engine():
        yield
        return
    # The path of a Unix socket has at most 107 bytes, so the socket gets its name through the open folder.
    handle = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        with Relay(f"/proc/self/fd/{handle}/{SOCKET}", target.port) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            yield
            server.shutdown()
    finally:
        os.unlink(SOCKET, dir_fd=handle)
        os.close(handle)
