import base64
import hashlib
import json
import logging
import os
import posixpath
import socket
import stat
import sys
import threading
import time
from pathlib import Path

import paramiko

logging.getLogger("paramiko").setLevel(logging.CRITICAL)
root = Path(sys.argv[1]).resolve()
long_lived = sys.argv[2:] == ["--long-lived"]
routes = sys.argv[2:] == ["--routes"]
resume = sys.argv[2:] == ["--resume"]
remote = root / "remote"
remote.mkdir()
password_checks = root / "password-checks.bin"
password_checks.touch()
host_key = paramiko.RSAKey.generate(2048)
jump_key = paramiko.RSAKey.generate(2048) if routes else None
host_key.write_private_key_file(str(root / "client.key"))
host_key.write_private_key_file(str(root / "client-encrypted.key"), password="synthetic-passphrase")
if routes:
    host_key.write_private_key_file(str(root / "client-rotated.key"), password="rotated-fixture")
stopped = threading.Event()
transports = []


class InterruptibleHandle(paramiko.SFTPHandle):
    """只在 --resume 回环测试中模拟中断、等待用户操作及一次性的同长度内容错误。"""

    def __init__(self, flags, transport):
        super().__init__(flags)
        self.transport = transport

    def stat(self):
        return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))

    def checkpoint(self, direction, offset):
        if offset < 256 * 1024:
            return
        marker = root / ("interrupt-" + direction)
        if marker.exists():
            marker.unlink()
            self.transport.close()
            raise EOFError()
        hold = root / ("hold-" + direction)
        if hold.exists():
            (root / ("waiting-" + direction)).touch()
            limit = time.monotonic() + 10
            while hold.exists() and time.monotonic() < limit and not stopped.wait(0.02):
                pass

    @staticmethod
    def maybe_corrupt(direction, offset, data):
        marker = root / ("corrupt-" + direction)
        if offset == 0 and isinstance(data, bytes) and data and marker.exists():
            marker.unlink()
            return bytes([data[0] ^ 1]) + data[1:]
        return data

    def write(self, offset, data):
        self.checkpoint("upload", offset)
        with (root / "upload-offsets").open("a") as offsets:
            offsets.write(f"{offset}\n")
        return super().write(offset, self.maybe_corrupt("upload", offset, data))

    def read(self, offset, length):
        self.checkpoint("download", offset)
        return self.maybe_corrupt("download", offset, super().read(offset, length))


class FixtureSftp(paramiko.SFTPServerInterface):
    def __init__(self, server, transport):
        super().__init__(server)
        self.transport = transport

    def canonicalize(self, path):
        return posixpath.normpath("/" + path.lstrip("/"))

    def local(self, path):
        target = (remote / path.lstrip("/")).resolve()
        if target != remote and remote not in target.parents:
            raise PermissionError("Fixture paths must stay within synthetic data")
        return target

    def stat(self, path):
        try:
            return paramiko.SFTPAttributes.from_stat(self.local(path).stat())
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    lstat = stat

    def list_folder(self, path):
        entries = []
        for item in self.local(path).iterdir():
            info = item.lstat()
            attributes = paramiko.SFTPAttributes.from_stat(info)
            # Windows 无特权目录联接在 lstat 中仍带 S_IFDIR，SFTP 端应将其报告为链接。
            if os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                attributes.st_mode = stat.S_IFLNK | 0o777
            attributes.filename = item.name
            entries.append(attributes)
        return entries

    def mkdir(self, path, attributes):
        try:
            self.local(path).mkdir()
            return paramiko.SFTP_OK
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def open(self, path, flags, attributes):
        try:
            if path == "/delayed-read.txt":
                # 测试切换账号或等待 IAM 校验失败后，再放行正在下载的文件。
                (root / "read-started").touch()
                deadline = time.monotonic() + (25 if long_lived else 10)
                while not (root / "release-read").exists():
                    if time.monotonic() >= deadline or stopped.wait(0.02):
                        return paramiko.SFTP_FAILURE
            descriptor = os.open(self.local(path), flags | getattr(os, "O_BINARY", 0), 0o600)
            mode = "r+b" if flags & os.O_RDWR else "wb" if flags & os.O_WRONLY else "rb"
            stream = os.fdopen(descriptor, mode)
            handle = InterruptibleHandle(flags, self.transport) if resume else paramiko.SFTPHandle(flags)
            handle.readfile = stream
            handle.writefile = stream
            return handle
        except OSError as error:
            return paramiko.SFTPServer.convert_errno(error.errno)

    def remove(self, path):
        self.local(path).unlink()
        return paramiko.SFTP_OK

    def chattr(self, path, attributes):
        if not resume or attributes.st_mode is None or not path.endswith(".part"):
            return paramiko.SFTP_OP_UNSUPPORTED
        self.local(path).chmod(stat.S_IMODE(attributes.st_mode) & 0o777)
        return paramiko.SFTP_OK

    def rename(self, source, destination):
        reject = root / "reject-replacement"
        if resume and source.endswith(".part") and reject.exists():
            reject.unlink()
            return paramiko.SFTP_FAILURE
        target = self.local(destination)
        if target.exists():
            return paramiko.SFTP_FAILURE
        self.local(source).rename(target)
        return paramiko.SFTP_OK


class FixtureServer(paramiko.ServerInterface):
    def __init__(self, jump=False):
        self.jump = jump
        self.username = ""
        self.ready = threading.Event()

    def check_auth_password(self, username, password):
        # 只计数，便于测试确认客户端不会在后台重复提交密码。
        with password_checks.open("ab") as counter:
            counter.write(b".")
        self.username = username
        if self.jump:
            return paramiko.AUTH_SUCCESSFUL if (username, password) == ("jump", "jump-test-only") else paramiko.AUTH_FAILED
        if username == "publickey-only":
            return paramiko.AUTH_FAILED
        return paramiko.AUTH_SUCCESSFUL if password == "test-only" else paramiko.AUTH_FAILED

    def check_auth_interactive(self, username, submethods):
        if username not in ("interactive", "interactive-files", "key-mfa"):
            return paramiko.AUTH_FAILED
        self.username = "sftp" if username == "interactive-files" else username
        return paramiko.InteractiveQuery("Fixture", "Test only", ("Pass\nword:", False), ("Code:", False))

    def check_auth_interactive_response(self, responses):
        return paramiko.AUTH_SUCCESSFUL if responses == ["fixture-factor", "fixture-code"] else paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        if username in ("interactive", "interactive-files") or username == "key-mfa" and self.username == "key-mfa":
            return "keyboard-interactive"
        if username == "key-mfa":
            return "publickey"
        if username == "publickey-only":
            return "publickey"
        return "password,publickey"

    def check_auth_publickey(self, username, key):
        self.username = username
        if username == "key-mfa" and key == host_key:
            return paramiko.AUTH_PARTIALLY_SUCCESSFUL
        return paramiko.AUTH_SUCCESSFUL if not self.jump and key == host_key else paramiko.AUTH_FAILED

    def check_channel_request(self, kind, channel_id):
        if not self.jump and kind == "session" and (not routes or not self.ready.is_set()):
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        # 跳板只通到本进程的 SSH，目标主机只通到本进程的回显端口。
        if routes and (self.jump or (self.username == "echo" and self.ready.is_set())):
            target = listener if self.jump else echo_listener
            if destination == target.getsockname():
                return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, *arguments):
        return True

    def check_channel_shell_request(self, channel):
        self.ready.set()
        return True

    def check_channel_window_change_request(self, channel, width, height, pixel_width, pixel_height):
        (root / "resized.txt").write_text(f"{width}x{height}")
        return True


def flood(channel):
    chunk = b"bounded-output-test-" * 1024
    remaining = 32 * 1024 * 1024
    try:
        while remaining:
            count = min(remaining, len(chunk))
            channel.sendall(chunk[:count])
            remaining -= count
    except (EOFError, OSError):
        pass
    finally:
        print(f"Flood attempted bytes: {32 * 1024 * 1024 - remaining}", flush=True)


def relay(peer, target, name):
    # 只使用监听套接字自身的地址，绝不按客户端传入的地址发起连接。
    def copy(source, sink):
        try:
            while data := source.recv(65536):
                sink.sendall(data)
        except (OSError, EOFError):
            pass
        finally:
            for stream in (source, sink):
                try:
                    stream.shutdown(socket.SHUT_RDWR)
                except (OSError, EOFError):
                    pass

    with peer, socket.create_connection(target.getsockname(), timeout=60) as remote_socket:
        with (root / f"{name}.bin").open("ab") as counter:
            counter.write(b".")
        threading.Thread(target=copy, args=(peer, remote_socket), daemon=True).start()
        copy(remote_socket, peer)


def accept_tunnels(transport, jump):
    target, name = (listener, "jump") if jump else (echo_listener, "forward")
    while transport.is_active() and not stopped.is_set():
        channel = transport.accept(0.25)
        if channel is not None:
            threading.Thread(target=relay, args=(channel, target, name), daemon=True).start()


def serve(connection, jump=False):
    transport = paramiko.Transport(connection)
    transports.append(transport)
    transport.add_server_key(jump_key if jump else host_key)
    transport.set_subsystem_handler("sftp", paramiko.SFTPServer, FixtureSftp, transport)
    server = FixtureServer(jump)
    original_send = transport._send_user_message
    delayed = False

    def send(message):
        nonlocal delayed
        if server.username == "startup-flood" and message.asbytes()[0] == 99 and not delayed:
            delayed = True
            channel = transport._channels.get(0)
            threading.Thread(target=flood, args=(channel,), daemon=True).start()
            return
        original_send(message)

    transport._send_user_message = send
    try:
        transport.start_server(server=server)
        if jump:
            accept_tunnels(transport, True)
            return
        channel = transport.accept(15)
        if channel is None:
            return
        # 长连接测试需跨过 IAM 定时校验，避免测试服务器先因空闲断开。
        channel.settimeout(150 if long_lived or routes else 15)
        if server.username in ("sftp", "startup-flood"):
            stopped.wait(150 if long_lived else 45)
            return
        if not server.ready.wait(150 if long_lived else 15):
            return
        if routes and server.username == "echo":
            threading.Thread(target=accept_tunnels, args=(transport, False), daemon=True).start()
        if server.username == "quiet":
            channel.sendall(b"renderer-ack-timeout")
            stopped.wait(45)
            return
        if server.username == "flood":
            time.sleep(0.2)
            flood(channel)
            stopped.wait(45)
            return
        pending = b""
        while transport.is_active():
            data = channel.recv(65536)
            if not data:
                break
            pending += data
            if b"finish\n" in pending:
                channel.sendall("最后一行 ✓\n".encode("utf-8"))
                channel.send_exit_status(0)
                channel.close()
                stopped.wait(45)
                return
            channel.sendall(data[:1])
            channel.sendall(data[1:])
    except (EOFError, OSError, paramiko.SSHException):
        pass
    finally:
        transport.close()


def watch_stdin():
    sys.stdin.readline()
    stopped.set()


def serve_local(connection, name):
    # 两种代理均仅支持无认证、到本测试目标的唯一请求。
    destination = listener.getsockname()
    address, port = destination
    with connection:
        connection.settimeout(60)
        if name == "echo":
            while data := connection.recv(65536):
                connection.sendall(data)
            return
        with connection.makefile("rb") as request:
            if name == "socks5":
                greeting = request.read(2)
                if len(greeting) != 2 or greeting[0] != 5 or 0 not in request.read(greeting[1]):
                    return
                connection.sendall(b"\x05\x00")
                if request.read(3) != b"\x05\x01\x00":
                    return
                kind = request.read(1)
                if kind == b"\x01":
                    if request.read(4) != socket.inet_aton(address):
                        return
                elif kind != b"\x03" or request.read(1 + len(address)) != bytes([len(address)]) + address.encode():
                    return
                if request.read(2) != port.to_bytes(2, "big"):
                    return
                connection.sendall(b"\x05\x00\x00\x01" + socket.inet_aton(address) + port.to_bytes(2, "big"))
            elif name == "http":
                authority = f"CONNECT {address}:{port} HTTP/1.".encode()
                if request.readline(512) not in (authority + b"0\r\n", authority + b"1\r\n"):
                    return
                for _ in range(32):
                    header = request.readline(512)
                    if header == b"\r\n":
                        break
                    if not header.endswith(b"\r\n") or b"authorization:" in header.lower():
                        return
                else:
                    return
                connection.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            else:
                return
        relay(connection, listener, name)


def listen():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(8)
    sock.settimeout(0.25)
    return sock


def accept_connections(sock, handler, *args):
    while not stopped.is_set():
        try:
            connection, _ = sock.accept()
        except socket.timeout:
            continue
        except OSError:
            return
        threading.Thread(target=handler, args=(connection, *args), daemon=True).start()


listener = listen()
listeners = {"target": listener}
if routes:
    def fingerprint(key):
        digest = hashlib.sha256(key.asbytes()).digest()
        return "SHA256:" + base64.b64encode(digest).decode().rstrip("=")

    listeners.update({name: listen() for name in ("jump", "echo", "socks5", "http")})
    echo_listener = listeners["echo"]
    for name in ("jump", "echo", "socks5", "http"):
        handler = (serve, True) if name == "jump" else (serve_local, name)
        threading.Thread(target=accept_connections, args=(listeners[name], *handler), daemon=True).start()
    manifest = {name: sock.getsockname()[1] for name, sock in listeners.items()}
    manifest.update(jumpKey=fingerprint(jump_key), targetKey=fingerprint(host_key))
    (root / "routes.tmp").write_text(json.dumps(manifest))
    (root / "routes.tmp").rename(root / "routes.json")
(root / "port.tmp").write_text(str(listener.getsockname()[1]))
(root / "port.tmp").replace(root / "port.txt")
threading.Thread(target=watch_stdin, daemon=True).start()
try:
    accept_connections(listener, serve)
finally:
    for sock in listeners.values():
        sock.close()
    for transport in transports:
        transport.close()
