using Renci.SshNet;

namespace TermLume.Shared.Services;

/// <summary>一次连接的认证上下文。任何凭据或交互回答都不进入主机配置。</summary>
public sealed class SshLogin
{
    internal SshLogin() { }
    internal string Secret { get; set; } = "";
    internal IPrivateKeySource? AgentKey { get; set; }
    internal Func<string, string>? Challenge { get; set; }
    internal bool InteractiveOnly { get; init; }
    internal string? RequiredFingerprint { get; init; }
    internal string? VerifiedFingerprint { get; set; }
}
