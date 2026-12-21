"""Synthetic SSH endpoint for monitor.integration.cjs. Never execute a received command."""
import logging
import socket
import sys
import threading
import time
from pathlib import Path

import paramiko

logging.getLogger("paramiko").setLevel(logging.CRITICAL)
root = Path(sys.argv[1])
sample = b"1200 5000 2000 150 200\n1400 5200 2050 350 800\n12345678 2345678\n65536 2048\n"


def respond(channel, mode):
    try:
        # Let Paramiko acknowledge the exec channel before returning synthetic output.
        time.sleep(0.05)
        if mode == "hold":
            while not channel.closed:
                time.sleep(0.02)
            return
        if mode == "malformed":
            channel.sendall(b"private-response\n")
        elif mode == "oversized":
            channel.sendall(sample + b" " * 8192)
        elif mode == "stderr":
            channel.sendall_stderr(b"private-response" * 512)
        elif mode == "unsupported":
            channel.sendall_stderr(b"private-response")
        else:
            channel.sendall(sample)
        channel.send_exit_status(1 if mode == "unsupported" else 0)
    except (EOFError, OSError, paramiko.SSHException):
        pass
    finally:
        channel.close()


class Server(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        if (username, password) == ("tester", "test-only"):
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, channel_id):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, *args):
        return True

    def check_channel_shell_request(self, channel):
        def echo():
            while data := channel.recv(2048):
                channel.sendall(data)
        threading.Thread(target=echo, daemon=True).start()
        return True

    def check_channel_exec_request(self, channel, command):
        assert b"\r" not in command and b"/proc/stat" in command and b"df -Pk /" in command
        if (root / "probe").exists():
            assert (root / "probe").read_bytes() == command
        else:
            (root / "probe").write_bytes(command)
        mode = (root / "mode").read_text()
        (root / "active").write_text(mode)
        threading.Thread(target=respond, args=(channel, mode), daemon=True).start()
        return True


with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    (root / "port").write_text(str(listener.getsockname()[1]))
    listener.settimeout(30)
    with listener.accept()[0] as sock:
        with paramiko.Transport(sock) as transport:
            transport.add_server_key(paramiko.RSAKey.generate(2048))
            transport.start_server(server=Server())
            channels = []
            while transport.is_active():
                channel = transport.accept(0.25)
                if channel:
                    channels.append(channel)
