using System.Text.Json;
using System.Text.RegularExpressions;
using Renci.SshNet.Common;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

namespace TermLume.Shared.Application;

public sealed partial class WorkspaceController
{
    private long credentialGeneration;

    private object ManageCredentials(JsonElement payload)
    {
        var credentials = new SshCredentialStore(store.DirectoryPath);
        switch (payload.GetProperty("action").GetString())
        {
            case "list": break;
            case "forgetAll" when payload.TryGetProperty("confirmed", out var consent) && consent.ValueKind == JsonValueKind.True:
                credentialGeneration++;
                credentials.ForgetAll();
                break;
            case "forget" when payload.TryGetProperty("hostId", out var id) && id.GetString() is { Length: > 0 } hostId:
                credentialGeneration++;
                credentials.Forget(hostId);
                break;
            default: throw new InvalidDataException("凭据请求无效。");
        }
        return credentials.Entries().Select(p => new { hostId = p.Key, p.Value.Name, p.Value.Key }).ToArray();
    }

    private SshCredentialStore.Entry? CredentialIdentity(SshCredentialStore credentials, HostProfile target, Route? route)
    {
        var trust = KnownHosts.Entries().Find(entry => entry.Port == target.Port &&
            string.Equals(entry.Address, target.Address, StringComparison.OrdinalIgnoreCase));
        if (trust is null) return null;
        var digest = credentials.Binding(target.Id, new
        {
            endpoint = Endpoint.From(target), route, trust.Endpoint, trust.Fingerprint, trust.Metadata.FirstTrustedAt
        });
        return new(target.Name, target.AuthType == "key", trust.Fingerprint, digest);
    }

    private static (string Secret, bool Remember, bool UseSaved) CredentialReply(JsonElement? reply, bool sftp)
    {
        if (reply is null || reply.Value.ValueKind == JsonValueKind.Null)
            throw new OperationCanceledException(sftp ? "已取消 SFTP 连接。" : "已取消连接。");
        var value = reply.Value;
        if (value.ValueKind == JsonValueKind.String) return (value.GetString()!, false, false);
        if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty("secret", out var secret) ||
            secret.ValueKind != JsonValueKind.String) throw new InvalidDataException("凭据请求无效。");
        bool Flag(string name) => value.TryGetProperty(name, out var flag) && flag.ValueKind == JsonValueKind.True;
        return (secret.GetString()!, Flag("remember"), Flag("useSaved"));
    }

    private async Task<object> ConnectWithCredentialsAsync(HostProfile target, Route? route, bool sftp,
        Action validate, CancellationToken cancellation, Func<SshLogin, Task<object>> connect, bool isJump = false)
    {
        var credentials = new SshCredentialStore(store.DirectoryPath);
        var initialGeneration = credentialGeneration;
        var mode = route?.Authentication ?? "default";
        var agent = mode is "agent" or "agentInteractive";
        var manual = mode is "default" or "keyInteractive";
        var canRemember = manual && SshCredentialStore.Supported;
        var endpoint = $"{target.Username}@{target.Address}:{target.Port}";
        var title = isJump ? Localization.Text("连接跳板机 · ") + target.Name : sftp ? Localization.Text("连接 SFTP · ") + target.Name :
            manual && target.AuthType == "key" ? Localization.Text("解锁 SSH 私钥") : Localization.Text("连接到 ") + target.Name;
        void Warn(string error) => Post(new { type = "credentialWarning", error });

        string Challenge(string request)
        {
            // SSH.NET 的回调在后台线程。提示来自远端，端点与窗口标题始终取本地信息。
            var prompt = Regex.Replace(request[..Math.Min(request.Length, 240)], @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+", " ").Trim();
            if (prompt.Length == 0) prompt = Localization.Text("请输入服务器要求的认证信息。");
            var response = Dispatcher.Invoke(() =>
            {
                validate();
                return host.RequestAsync<JsonElement?>("credential", new
                {
                    title = Localization.Text("SSH 键盘交互验证"), endpoint, authMode = "challenge", prompt, language = Localization.Language
                });
            }).WaitAsync(cancellation).GetAwaiter().GetResult();
            Dispatcher.Invoke(() => { validate(); return true; });
            return CredentialReply(response, sftp).Secret;
        }

        var rejected = 0;
        var checkSaved = canRemember;
        while (true)
        {
            validate();
            SshCredentialStore.Entry? saved = null;
            if (checkSaved)
            {
                checkSaved = false;
                try
                {
                    var entry = credentials.Entries().GetValueOrDefault(target.Id);
                    if (entry is not null && entry.Binding == CredentialIdentity(credentials, target, route)?.Binding)
                        saved = entry;
                }
                catch (IOException) { Warn("无法读取本机 SSH 凭据索引。"); canRemember = false; }
            }
            var reply = await host.RequestAsync<JsonElement?>("credential", new
            {
                title, endpoint, key = manual && target.AuthType == "key", retry = rejected > 0,
                authMode = agent ? "agent" : manual ? "manual" : "interactive",
                canRemember, hasSaved = saved is not null, fingerprint = route?.AgentFingerprint, language = Localization.Language
            });
            validate();
            var (secret, remember, useSaved) = CredentialReply(reply, sftp);
            if (useSaved)
            {
                if (saved is null || saved.Binding != CredentialIdentity(credentials, target, route)?.Binding)
                    throw new InvalidOperationException("保存的凭据不可用，请重新输入。");
                try { secret = credentials.Read(target.Id, saved); }
                catch (IOException)
                {
                    Warn("保存的凭据不可用，请重新输入。");
                    continue;
                }
            }
            var login = new SshLogin
            {
                Secret = manual ? secret : "",
                RequiredFingerprint = useSaved ? saved!.Fingerprint : null,
                InteractiveOnly = mode == "interactive",
                Challenge = mode is "interactive" or "agentInteractive" or "keyInteractive" ? Challenge : null
            };
            try
            {
                if (agent) login.AgentKey = await SshAgent.OpenKeyAsync(route!.AgentFingerprint!, cancellation);
                validate();
                var result = await connect(login);
                if (canRemember && remember && !useSaved && secret.Length > 0 && initialGeneration == credentialGeneration)
                {
                    // 已建连后保存失败不应触发重复连接，也不能跨账号写入凭据。
                    try
                    {
                        validate();
                        var identity = CredentialIdentity(credentials, target, route);
                        if (identity is null || identity.Fingerprint != login.VerifiedFingerprint) throw new IOException();
                        credentials.Save(target.Id, identity, secret);
                    }
                    catch (Exception ex) when (ex is not OutOfMemoryException) { Warn("连接成功，但未能在系统凭据库保存凭据。"); }
                }
                return result;
            }
            catch (PrivateKeyUnlockException error) when (useSaved && error.InnerException is not (IOException or UnauthorizedAccessException))
            {
                // 私钥可能已在原路径换用新口令。只允许重新输入，不自动更新或删除旧凭据。
                rejected++;
            }
            catch (PasswordRejectedException error)
            {
                if (useSaved)
                {
                    try { credentials.Forget(target.Id, saved); }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { Warn("未能删除已失效的凭据。"); }
                }
                if (++rejected >= 3)
                    throw new SshAuthenticationException("密码认证连续失败 3 次，请检查用户名和密码后重新连接。", error);
            }
            finally
            {
                (login.AgentKey as IDisposable)?.Dispose();
                login.AgentKey = null;
                login.Secret = "";
                login.Challenge = null;
            }
        }
    }
}
