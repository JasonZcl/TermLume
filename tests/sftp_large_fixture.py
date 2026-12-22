"""Read-only SFTP fixture. Drop the first connection partway through an actual read."""
import os
import posixpath
import socket
import sys
import threading
from pathlib import Path

import paramiko

source = Path(sys.argv[1]) / "large.bin"
interrupt_at = int(sys.argv[2])
host_key = paramiko.RSAKey.generate(2048)
stop = threading.Event()
dropped = False


class Server(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        if (username, password) == ("large-test", "fixture-only"):
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password"

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


class File(paramiko.SFTPHandle):
    def __init__(self, transport):
        super().__init__(os.O_RDONLY)
        self.transport = transport
        self.readfile = source.open("rb")

    def read(self, offset, length):
        global dropped
        if not dropped and offset >= interrupt_at:
            dropped = True
            self.transport.close()
            raise EOFError()
        return super().read(offset, length)

    def stat(self):
        return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))


class Files(paramiko.SFTPServerInterface):
    def __init__(self, server, transport):
        super().__init__(server)
        self.transport = transport

    def canonicalize(self, path):
        return posixpath.normpath("/" + path.lstrip("/"))

    def stat(self, path):
        path = self.canonicalize(path)
        if path not in ["/", "/large.bin"]:
            return paramiko.SFTP_NO_SUCH_FILE
        return paramiko.SFTPAttributes.from_stat((source if path != "/" else source.parent).stat())

    lstat = stat

    def list_folder(self, path):
        if self.canonicalize(path) != "/":
            return paramiko.SFTP_NO_SUCH_FILE
        result = self.stat("/large.bin")
        result.filename = source.name
        return [result]

    def open(self, path, flags, attributes):
        if path != "/large.bin" or flags & (os.O_WRONLY | os.O_RDWR):
            return paramiko.SFTP_PERMISSION_DENIED
        return File(self.transport)


def watch():
    sys.stdin.readline()
    stop.set()


threading.Thread(target=watch, daemon=True).start()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen(2)
    listener.settimeout(0.25)
    print(listener.getsockname()[1], flush=True)
    while not stop.is_set():
        try:
            sock, _ = listener.accept()
        except socket.timeout:
            continue
        with sock, paramiko.Transport(sock) as transport:
            transport.add_server_key(host_key)
            transport.set_subsystem_handler("sftp", paramiko.SFTPServer, Files, transport)
            transport.start_server(server=Server())
            channel = transport.accept(15)
            while channel is not None and transport.is_active() and not stop.wait(0.15):
                pass
