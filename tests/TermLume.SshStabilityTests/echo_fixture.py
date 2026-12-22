"""Loopback-only SSH echo channels. Input is echoed as bytes, never executed."""

import contextlib
import io
import json
import logging
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time

import paramiko


logging.getLogger("paramiko").setLevel(logging.CRITICAL)
server_key = paramiko.RSAKey.generate(2048)
secret = secrets.token_hex(32)
agent_key = None
channels = set()
gate = threading.Lock()


@contextlib.contextmanager
def isolated_agent():
    """Start a fresh Unix OpenSSH Agent without inheriting the user's agent or keys."""
    global agent_key
    agent_key = paramiko.RSAKey.generate(2048)
    data = io.StringIO()
    agent_key.write_private_key(data)
    with tempfile.TemporaryDirectory(prefix="tl-agent-") as root:
        path = os.path.join(root, "agent")
        env = {"PATH": os.environ["PATH"], "HOME": root, "SSH_AUTH_SOCK": path}
        with subprocess.Popen(["ssh-agent", "-D", "-a", path], env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL) as agent:
            try:
                for _ in range(100):
                    if agent.poll() is not None:
                        raise RuntimeError("ssh-agent failed")
                    if os.path.exists(path):
                        break
                    time.sleep(0.02)
                subprocess.run(["ssh-add", "-q", "-"], input=data.getvalue().encode(), env=env,
                               check=True, timeout=10, stdout=subprocess.DEVNULL)
                yield path
            finally:
                agent.terminate()
                try:
                    agent.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    agent.kill()


class EchoServer(paramiko.ServerInterface):
    def get_allowed_auths(self, username):
        return "publickey" if agent_key else "password"

    def check_auth_password(self, username, password):
        if agent_key is None and username == "fixture" and password == secret:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        if agent_key and username == "fixture" and key == agent_key:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session" and chanid == 0:
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, *args):
        return True

    def check_channel_shell_request(self, channel):
        return True


class KeepAliveCounter(paramiko.Packetizer):
    ignores = 0

    def read_message(self):
        kind, message = super().read_message()
        if kind == paramiko.common.MSG_IGNORE:
            self.ignores += 1
        return kind, message


def serve(connection):
    with connection, paramiko.Transport(connection, packetizer_class=KeepAliveCounter) as transport:
        transport.add_server_key(server_key)
        transport.start_server(server=EchoServer())
        channel = transport.accept(30)
        if channel is None:
            return
        with gate:
            channels.add(transport)
        try:
            while data := channel.recv(4096):
                channel.sendall(data)
        except (EOFError, OSError):
            pass
        finally:
            transport.close()
            with gate:
                channels.discard(transport)


def listen(server):
    while True:
        connection, _ = server.accept()
        threading.Thread(target=serve, args=(connection,), daemon=True).start()


with isolated_agent() if "--agent" in sys.argv else contextlib.nullcontext() as agent_socket:
    with socket.create_server(("127.0.0.1", 0), backlog=16) as listener:
        threading.Thread(target=listen, args=(listener,), daemon=True).start()
        print(json.dumps(dict(port=listener.getsockname()[1], host=server_key.fingerprint,
                              secret=secret if agent_key is None else "", socket=agent_socket,
                              fingerprint=agent_key.fingerprint if agent_key else None)), flush=True)
        for line in sys.stdin:
            if line.strip() != "stats":
                break
            with gate:
                print(json.dumps(sorted(t.packetizer.ignores for t in channels)), flush=True)
