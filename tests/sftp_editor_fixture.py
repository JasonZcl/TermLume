"""Loopback-only SFTP service with simulated Unix modes, including on Windows."""
import logging
import os
import posixpath
import socket
import stat
import sys
import threading
from pathlib import Path

import paramiko

logging.getLogger("paramiko").setLevel(logging.CRITICAL)
root = Path(sys.argv[1]).resolve()
remote = root / "remote"
remote.mkdir()
modes = {}
key = paramiko.RSAKey.generate(2048)


def local(path):
    item = (remote / path.lstrip("/")).resolve()
    if remote not in item.parents and item != remote:
        raise PermissionError("outside fixture")
    return item


def attrs(item):
    a = paramiko.SFTPAttributes.from_stat(item.stat())
    a.filename = item.name
    a.st_uid = 123
    a.st_gid = 456
    mode = modes.get(item, 0o755 if item.is_dir() else 0o640)
    if item.name == "special":
        mode |= stat.S_ISUID
    kind = stat.S_IFLNK if item.name == "link" else stat.S_IFMT(a.st_mode)
    a.st_mode = kind | mode
    return a


class Handle(paramiko.SFTPHandle):
    def stat(self):
        return attrs(self.item)


class EditorFiles(paramiko.SFTPServerInterface):
    def canonicalize(self, path):
        return posixpath.normpath("/" + path.lstrip("/"))

    def stat(self, path):
        return attrs(local(path)) if local(path).exists() else paramiko.SFTP_NO_SUCH_FILE

    lstat = stat

    def list_folder(self, path):
        return [attrs(item) for item in local(path).iterdir()]

    def open(self, path, flags, attributes):
        item = local(path)
        if item.name == "readonly.txt" and flags & (os.O_RDWR | os.O_WRONLY):
            return paramiko.SFTP_PERMISSION_DENIED
        if item.name == "pending.part" and modes.get(item.parent) != 0o700:
            return paramiko.SFTP_PERMISSION_DENIED
        mode = "r+b" if flags & os.O_RDWR else "wb" if flags & os.O_WRONLY else "rb"
        try:
            handle = Handle(flags)
            handle.item = item
            descriptor = os.open(item, flags | getattr(os, "O_BINARY", 0), 0o600)
            handle.readfile = handle.writefile = os.fdopen(descriptor, mode)
            return handle
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def chattr(self, path, attributes):
        if (root / "deny-chmod").is_file():
            return paramiko.SFTP_PERMISSION_DENIED
        modes[local(path)] = stat.S_IMODE(attributes.st_mode)
        return paramiko.SFTP_OK

    def mkdir(self, path, attributes):
        local(path).mkdir()
        return paramiko.SFTP_OK

    def rmdir(self, path):
        local(path).rmdir()
        modes.pop(local(path), None)
        return paramiko.SFTP_OK

    def remove(self, path):
        local(path).unlink()
        modes.pop(local(path), None)
        return paramiko.SFTP_OK

    def rename(self, old, new):
        source, target = local(old), local(new)
        if source.name == "pending.part":
            if (root / "fail-commit").is_file():
                return paramiko.SFTP_FAILURE
            if (root / "race-commit").is_file():
                target.write_bytes(b"concurrent creation")
        if target.exists():
            return paramiko.SFTP_FAILURE
        source.rename(target)
        if source in modes:
            modes[target] = modes.pop(source)
        return paramiko.SFTP_OK


class Server(paramiko.ServerInterface):
    def check_auth_password(self, username, password):
        if username == "sftp" and password == "test-only":
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session":
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen()
(root / "port.txt").write_text(str(listener.getsockname()[1]))


def serve():
    while True:
        transport = paramiko.Transport(listener.accept()[0])
        transport.add_server_key(key)
        transport.set_subsystem_handler("sftp", paramiko.SFTPServer, EditorFiles)
        transport.start_server(server=Server())


threading.Thread(target=serve, daemon=True).start()
sys.stdin.readline()
