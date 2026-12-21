using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Messages.Transport;
using Renci.SshNet.Security;
using TermLume.Shared.Models;

namespace TermLume.Shared.Services;

internal sealed class PrivateKeyUnlockException(Exception cause)
    : SshAuthenticationException(UserMessages.From(cause, "privateKey"), cause);

internal sealed class PasswordRejectedException(SshAuthenticationException cause)
    : SshAuthenticationException("服务器拒绝了密码，请重新输入。", cause);

/// <summary>供 SSH 与 SFTP 共用的一次性认证资源；连接结束后由会话统一释放。</summary>
public sealed class SshAuthentication : IDisposable
{
    private readonly PrivateKeyFile? key;
    private readonly AuthenticationMethod[] methods;
    private readonly SshLogin? login;
    private volatile Exception? challengeFailure;
    private int prompts;
    private SshTransport? transport;
    private volatile bool rejectedHostKey;
    public ConnectionInfo Connection { get; }

    public SshAuthentication(HostProfile host, string secret, ConnectionSettings? settings = null, SshTransport? transport = null, SshLogin? login = null)
    {
        settings ??= new();
        settings.Validate();
        this.login = login;
        var selected = new List<AuthenticationMethod>();
        if (login?.AgentKey is { } agentKey)
            selected.Add(new PrivateKeyAuthenticationMethod(host.Username, agentKey));
        else if (login?.InteractiveOnly != true && host.AuthType == "key")
        {
            try { key = string.IsNullOrEmpty(secret) ? new PrivateKeyFile(host.PrivateKeyPath) : new PrivateKeyFile(host.PrivateKeyPath, secret); }
            catch (Exception error) when (error is not OutOfMemoryException)
            {
                throw new PrivateKeyUnlockException(error);
            }
            selected.Add(new PrivateKeyAuthenticationMethod(host.Username, new ModernPrivateKeySource(key)));
        }
        else if (login?.InteractiveOnly != true) selected.Add(new PasswordAuthenticationMethod(host.Username, secret));
        if (login?.Challenge is not null)
        {
            var interactive = new KeyboardInteractiveAuthenticationMethod(host.Username);
            interactive.AuthenticationPrompt += (_, args) =>
            {
                try
                {
                    foreach (var prompt in args.Prompts)
                    {
                        if (++prompts > 8 || login.VerifiedFingerprint is null || login.Challenge is not { } answer)
                            throw new SshAuthenticationException("交互认证请求异常，已停止连接。");
                        prompt.Response = answer(prompt.Request ?? "");
                    }
                }
                catch (Exception error)
                {
                    challengeFailure = error;
                    throw;
                }
            };
            selected.Add(interactive);
        }
        methods = selected.ToArray();
        Connection = transport switch
        {
            null => new ConnectionInfo(host.Address, host.Port, host.Username, methods),
            { Proxy: ProxyTypes.None } => new ConnectionInfo(transport.Host, transport.Port, host.Username, methods),
            _ => new ConnectionInfo(host.Address, host.Port, host.Username, transport.Proxy, transport.Host, transport.Port, "", "", methods)
        };
        Connection.Timeout = TimeSpan.FromSeconds(settings.ConnectTimeoutSeconds);
        transport?.Retain();
        this.transport = transport;
    }

    internal void Configure(BaseClient client, ConnectionSettings settings, Func<HostKeyEventArgs, bool> verifyHostKey)
    {
        client.KeepAliveInterval = settings.KeepAliveInterval;
        client.HostKeyReceived += (_, args) =>
        {
            var fingerprint = "SHA256:" + args.FingerPrintSHA256;
            args.CanTrust = (login?.RequiredFingerprint is null || login.RequiredFingerprint == fingerprint) && verifyHostKey(args);
            if (args.CanTrust && login is not null) login.VerifiedFingerprint = fingerprint;
            if (!args.CanTrust) rejectedHostKey = true;
        };
    }

    internal ConnectionFailure FailureFor(Exception error) =>
        rejectedHostKey ? ConnectionFailure.HostKeyRejected : ConnectionFailure.Classify(error);

    internal async Task ConnectAsync(BaseClient client, CancellationToken cancellationToken)
    {
        using var cancelSigning = login?.AgentKey is IDisposable source
            ? cancellationToken.Register(source.Dispose) : default;
        try
        {
            await Task.Run(() => client.ConnectAsync(cancellationToken), cancellationToken).ConfigureAwait(false);
        }
        catch (Exception error) when (rejectedHostKey)
        {
            // 回调明确拒绝身份时，即使底层同时报连接中断也不得自动重试。
            throw new SshConnectionException(ConnectionFailure.HostKeyRejected.Message, DisconnectReason.HostKeyNotVerifiable, error);
        }
        catch (Exception) when (challengeFailure is not null)
        {
            throw challengeFailure;
        }
        catch (SshAuthenticationException error) when (login?.Challenge is not null && !Localization.HasTranslation(error.Message))
        {
            throw new SshAuthenticationException("服务器未接受交互认证，请检查认证方式和验证信息。", error);
        }
        catch (SshAuthenticationException error) when (methods[0] is PasswordAuthenticationMethod method)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // 只在服务器拒绝这次输入后仍允许密码认证时重试，不根据英文异常文本猜测。
            if (method.AllowedAuthentications?.Contains(method.Name) == true)
                throw new PasswordRejectedException(error);
            throw new SshAuthenticationException("服务器未接受密码认证，请检查用户名和服务器允许的登录方式。", error);
        }
    }

    public void Dispose()
    {
        foreach (var method in methods) method.Dispose();
        key?.Dispose();
        Interlocked.Exchange(ref transport, null)?.Release();
    }

    private sealed class ModernPrivateKeySource(PrivateKeyFile key) : IPrivateKeySource
    {
        // 排除旧的 RSA/SHA-1 与 DSA 签名算法，不影响同一 RSA 私钥使用 SHA-2 认证。
        public IReadOnlyCollection<HostAlgorithm> HostKeyAlgorithms { get; } = key.HostKeyAlgorithms
            .Where(algorithm => algorithm.Name is not ("ssh-rsa" or "ssh-dss")).ToArray();
    }
}
