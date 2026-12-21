using System.Buffers.Binary;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Security;
using Renci.SshNet.Security.Cryptography;

[assembly: InternalsVisibleTo("TermLume.AuthenticationTests")]

namespace TermLume.Shared.Services;

/// <summary>仅将算法和公开指纹提供给界面，不读取私钥，也不保留可能含身份信息的密钥备注。</summary>
public sealed record SshAgentKey(string Algorithm, string Fingerprint);

public static class SshAgent
{
    private static readonly SshAgentClient Local = new(ConnectAsync);

    public static Task<IReadOnlyList<SshAgentKey>> ListKeysAsync(CancellationToken cancellationToken = default) =>
        Task.Run(() => Local.ListKeysAsync(cancellationToken), cancellationToken);

    public static Task<IPrivateKeySource> OpenKeyAsync(string fingerprint, CancellationToken cancellationToken = default) =>
        Task.Run(() => Local.OpenKeyAsync(fingerprint, cancellationToken), cancellationToken);

    public static bool IsValidFingerprint(string? value)
    {
        if (value is not { Length: 50 } || !value.StartsWith("SHA256:", StringComparison.Ordinal)) return false;
        Span<byte> digest = stackalloc byte[32];
        return Convert.TryFromBase64String(value[7..] + "=", digest, out var size) && size == digest.Length &&
            Convert.ToBase64String(digest).AsSpan(0, 43).SequenceEqual(value.AsSpan(7));
    }

    // 端点仅取自系统，不接受工作区、主机配置、网页或远端传入的管道名、路径及网络地址。
    private static async Task<Stream> ConnectAsync(CancellationToken token)
    {
        if (OperatingSystem.IsWindows())
        {
            // Win32 OpenSSH 不授予普通用户 FILE_CREATE_PIPE_INSTANCE，不能用包含该权限的 GENERIC_WRITE。
            var pipe = new NamedPipeClientStream(".", "openssh-ssh-agent", PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize,
                PipeOptions.Asynchronous, TokenImpersonationLevel.Impersonation, HandleInheritability.None);
            try
            {
                await pipe.ConnectAsync(token).ConfigureAwait(false);
                // Windows OpenSSH 服务由系统运行。写入任何请求前排除普通用户抢占的同名管道。
                var owner = pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
                if (owner is null || !(owner.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                                       owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)))
                    throw new SshAuthenticationException("无法验证本机 OpenSSH Agent 服务，请检查系统服务。");
                return pipe;
            }
            catch { pipe.Dispose(); throw; }
        }

        var path = Environment.GetEnvironmentVariable("SSH_AUTH_SOCK");
        if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path))
            throw new SshAuthenticationException("未找到本机 SSH Agent，请检查 SSH_AUTH_SOCK。");
        var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        try
        {
            await socket.ConnectAsync(new UnixDomainSocketEndPoint(path), token).ConfigureAwait(false);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch { socket.Dispose(); throw; }
    }
}

/// <summary>RFC 9987 客户端。仅支持枚举和用户认证签名，不实现转发、增删密钥或任意扩展。</summary>
internal sealed class SshAgentClient(Func<CancellationToken, Task<Stream>> connect, TimeSpan? timeout = null)
{
    private const byte Failure = 5, RequestIdentities = 11, IdentitiesAnswer = 12, SignRequest = 13, SignResponse = 14;
    private const int MaxPacketBytes = 256 * 1024;
    private sealed record Identity(SshAgentKey Key, byte[] Blob);

    internal async Task<IReadOnlyList<SshAgentKey>> ListKeysAsync(CancellationToken token) =>
        (await ReadKeysAsync(token).ConfigureAwait(false)).Select(item => item.Key).ToArray();

    internal async Task<IPrivateKeySource> OpenKeyAsync(string fingerprint, CancellationToken token)
    {
        if (!SshAgent.IsValidFingerprint(fingerprint))
            throw new SshAuthenticationException("请为此主机选择本机 SSH Agent 中的密钥。");
        var keys = await ReadKeysAsync(token).ConfigureAwait(false);
        var identity = keys.FirstOrDefault(item => item.Key.Fingerprint == fingerprint)
            ?? throw new SshAuthenticationException("SSH Agent 中找不到已绑定的密钥，请重新加载该密钥或更改绑定。");
        token.ThrowIfCancellationRequested();
        return new Source(this, identity, token);
    }

    private async Task<List<Identity>> ReadKeysAsync(CancellationToken token)
    {
        var packet = await ExchangeAsync([RequestIdentities], token).ConfigureAwait(false);
        var reader = new PacketReader(packet);
        if (reader.ReadByte() != IdentitiesAnswer) throw InvalidReply();
        var count = reader.ReadUInt32();
        if (count > 256) throw InvalidReply();
        var keys = new List<Identity>();
        for (var i = 0; i < count; i++)
        {
            var blob = reader.ReadString();
            reader.ReadString(); // comment
            if (!TryAlgorithm(blob, out var name)) continue;
            var fingerprint = "SHA256:" + Convert.ToBase64String(SHA256.HashData(blob)).TrimEnd('=');
            if (keys.Any(item => item.Key.Fingerprint == fingerprint)) continue;
            keys.Add(new Identity(new SshAgentKey(name, fingerprint), blob.ToArray()));
        }
        reader.RequireEnd();
        if (keys.Count == 0)
            throw new SshAuthenticationException("SSH Agent 中没有可用密钥。请加载 Ed25519、ECDSA 或至少 2048 位的 RSA 密钥。");
        return keys;
    }

    private static bool TryAlgorithm(ReadOnlySpan<byte> blob, out string name)
    {
        var reader = new PacketReader(blob);
        var type = reader.ReadString();
        name = type.Length <= 64 ? Encoding.ASCII.GetString(type) : "";
        switch (name)
        {
            case "ssh-ed25519":
                if (reader.ReadString().Length != 32) return false;
                break;
            case "ecdsa-sha2-nistp256" or "ecdsa-sha2-nistp384" or "ecdsa-sha2-nistp521":
                if (!reader.ReadString().SequenceEqual(type["ecdsa-sha2-".Length..])) return false;
                var point = reader.ReadString();
                var length = name switch { "ecdsa-sha2-nistp256" => 65, "ecdsa-sha2-nistp384" => 97, _ => 133 };
                if (point.Length != length || point[0] != 4) return false;
                break;
            case "ssh-rsa":
                // ssh-rsa 仅是公钥格式。只提供两种 SHA-2 签名算法，不退回 SHA-1。
                var exponent = reader.ReadPositiveInteger();
                var modulus = reader.ReadPositiveInteger();
                if (exponent.Length is 0 or > 8 || (exponent[^1] & 1) == 0 || exponent is [1] ||
                    modulus.Length is < 256 or > 2048 || (modulus[^1] & 1) == 0 ||
                    modulus.Length == 256 && modulus[0] < 128) return false;
                break;
            default: return false;
        }
        reader.RequireEnd();
        return true;
    }

    private async Task<byte[]> ExchangeAsync(byte[] request, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(timeout ?? TimeSpan.FromSeconds(request[0] == SignRequest ? 30 : 5));
        var ct = deadline.Token;
        try
        {
            using var stream = await connect(ct).ConfigureAwait(false);
            var frame = new byte[4 + request.Length];
            BinaryPrimitives.WriteUInt32BigEndian(frame, (uint)request.Length);
            request.CopyTo(frame, 4);
            await stream.WriteAsync(frame, ct).ConfigureAwait(false);
            var header = new byte[4];
            await stream.ReadExactlyAsync(header, ct).ConfigureAwait(false);
            var size = BinaryPrimitives.ReadUInt32BigEndian(header);
            if (size is 0 or > MaxPacketBytes) throw InvalidReply();
            var reply = new byte[size];
            await stream.ReadExactlyAsync(reply, ct).ConfigureAwait(false);
            if (reply[0] == Failure)
                throw new SshAuthenticationException(request[0] == SignRequest
                    ? "SSH Agent 拒绝签名，请检查密钥是否已解锁并确认授权。"
                    : "SSH Agent 拒绝列出密钥，请检查是否已解锁。");
            return reply;
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            throw new SshAuthenticationException("本机 SSH Agent 响应超时，请检查服务和授权提示。");
        }
        catch (EndOfStreamException) { throw InvalidReply(); }
        catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception or UnauthorizedAccessException
            or ArgumentException or System.Security.SecurityException or NotSupportedException)
        {
            token.ThrowIfCancellationRequested();
            throw new SshAuthenticationException("无法连接本机 SSH Agent，请检查服务是否已启动。");
        }
    }

    private sealed class Source : IPrivateKeySource, IDisposable
    {
        private CancellationTokenSource? lifetime;
        public IReadOnlyCollection<HostAlgorithm> HostKeyAlgorithms { get; }

        internal Source(SshAgentClient agent, Identity identity, CancellationToken token)
        {
            lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
            var name = identity.Key.Algorithm;
            HostKeyAlgorithms = name == "ssh-rsa"
                ? [new Algorithm("rsa-sha2-512", identity.Blob, agent, lifetime.Token),
                   new Algorithm("rsa-sha2-256", identity.Blob, agent, lifetime.Token)]
                : [new Algorithm(name, identity.Blob, agent, lifetime.Token)];
        }

        public void Dispose()
        {
            var pending = Interlocked.Exchange(ref lifetime, null);
            pending?.Cancel();
            pending?.Dispose();
        }
    }

    private sealed class Algorithm(string name, byte[] blob, SshAgentClient agent, CancellationToken token)
        : HostAlgorithm(name)
    {
        public override byte[] Data => blob.ToArray();

        // SSH.NET 的签名回调是同步接口，所在的 ConnectAsync 已在后台线程运行。
        public override byte[] Sign(byte[] data)
        {
            token.ThrowIfCancellationRequested();
            // 仅签署 SSH.NET 生成的 RFC 4252 publickey 用户认证请求，并再次核对算法和公钥。
            var auth = new PacketReader(data);
            if (data.Length > 64 * 1024 || auth.ReadString().Length is 0 or > 128 || auth.ReadByte() != 50 ||
                auth.ReadString().IsEmpty || !auth.ReadString().SequenceEqual("ssh-connection"u8) ||
                !auth.ReadString().SequenceEqual("publickey"u8) || auth.ReadByte() != 1 ||
                !auth.ReadString().SequenceEqual(Encoding.ASCII.GetBytes(Name)) || !auth.ReadString().SequenceEqual(blob))
                throw InvalidReply();
            auth.RequireEnd();

            var request = new byte[1 + 4 + blob.Length + 4 + data.Length + 4];
            request[0] = SignRequest;
            BinaryPrimitives.WriteUInt32BigEndian(request.AsSpan(1), (uint)blob.Length);
            blob.CopyTo(request, 5);
            BinaryPrimitives.WriteUInt32BigEndian(request.AsSpan(5 + blob.Length), (uint)data.Length);
            data.CopyTo(request, 9 + blob.Length);
            uint flags = Name switch { "rsa-sha2-512" => 4, "rsa-sha2-256" => 2, _ => 0 };
            BinaryPrimitives.WriteUInt32BigEndian(request.AsSpan(request.Length - 4), flags);
            var response = new PacketReader(agent.ExchangeAsync(request, token).GetAwaiter().GetResult());
            if (response.ReadByte() != SignResponse) throw InvalidReply();
            var signature = response.ReadString().ToArray();
            response.RequireEnd();
            if (!VerifySignature(data, signature)) throw InvalidReply();
            token.ThrowIfCancellationRequested();
            return signature;
        }

        public override bool VerifySignature(byte[] data, byte[] signature)
        {
            try
            {
                var reader = new PacketReader(signature);
                if (!reader.ReadString().SequenceEqual(Encoding.ASCII.GetBytes(Name))) return false;
                var raw = reader.ReadString();
                if (raw.Length is 0 or > 2048) return false;
                reader.RequireEnd();
                var key = new SshKeyData(blob);
                if (Name is "rsa-sha2-256" or "rsa-sha2-512")
                {
                    using var rsa = new RsaKey(key);
                    using var verifier = new RsaDigitalSignature(rsa, Name == "rsa-sha2-512" ? HashAlgorithmName.SHA512 : HashAlgorithmName.SHA256);
                    return new KeyHostAlgorithm(Name, rsa, verifier).VerifySignature(data, signature);
                }
                if (Name == "ssh-ed25519")
                {
                    if (raw.Length != 64) return false;
                    using var ed = new ED25519Key(key);
                    return new KeyHostAlgorithm(Name, ed).VerifySignature(data, signature);
                }
                var parts = new PacketReader(raw);
                if (parts.ReadPositiveInteger().Length is 0 or > 66 || parts.ReadPositiveInteger().Length is 0 or > 66)
                    return false;
                parts.RequireEnd();
                using var ec = new EcdsaKey(key);
                return new KeyHostAlgorithm(Name, ec).VerifySignature(data, signature);
            }
            catch (Exception error) when (error is not OutOfMemoryException) { return false; }
        }
    }

    private static SshAuthenticationException InvalidReply() => new("SSH Agent 返回的密钥或签名无效，请检查本机服务。");

    private ref struct PacketReader(ReadOnlySpan<byte> packet)
    {
        private ReadOnlySpan<byte> remaining = packet;

        public byte ReadByte()
        {
            if (remaining.IsEmpty) throw InvalidReply();
            var value = remaining[0];
            remaining = remaining[1..];
            return value;
        }

        public uint ReadUInt32()
        {
            if (remaining.Length < 4) throw InvalidReply();
            var value = BinaryPrimitives.ReadUInt32BigEndian(remaining);
            remaining = remaining[4..];
            return value;
        }

        public ReadOnlySpan<byte> ReadString()
        {
            var count = ReadUInt32();
            if (count > remaining.Length) throw InvalidReply();
            var value = remaining[..(int)count];
            remaining = remaining[(int)count..];
            return value;
        }

        // SSH mpint 正数只在最高位为 1 时需要前导零。空值也用于标记零或非法编码。
        public ReadOnlySpan<byte> ReadPositiveInteger()
        {
            var bytes = ReadString();
            if (bytes.IsEmpty || bytes[0] >= 128) return [];
            if (bytes[0] != 0) return bytes;
            return bytes is [0, >= 128, ..] ? bytes[1..] : [];
        }

        public void RequireEnd() { if (!remaining.IsEmpty) throw InvalidReply(); }
    }
}
