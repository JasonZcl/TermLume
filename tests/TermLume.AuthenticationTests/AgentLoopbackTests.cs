using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text;
using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Messages.Transport;
using TermLume.Shared.Models;
using TermLume.Shared.Services;

internal static partial class AgentTests
{
    /// <summary>Only the isolated Paramiko fixture and its freshly generated test key participate.</summary>
    private static async Task RunLoopbackAsync(string python, [CallerFilePath] string sourcePath = "")
    {
        var script = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(sourcePath)!, "..", "TermLume.SecurityTests", "ssh_fixture.py"));
        var root = Directory.CreateTempSubdirectory("TermLume-agent-test-");
        try
        {
            using var server = Process.Start(new ProcessStartInfo(python)
            {
                ArgumentList = { "-I", "-B", script, root.FullName },
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
            }) ?? throw new InvalidOperationException("Cannot start the Paramiko loopback fixture.");
            try
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                var portFile = Path.Combine(root.FullName, "port.txt");
                int port;
                while (!File.Exists(portFile) || !int.TryParse(await File.ReadAllTextAsync(portFile, deadline.Token), out port))
                {
                    if (server.HasExited) throw new InvalidOperationException("Paramiko loopback fixture exited before startup.");
                    await Task.Delay(50, deadline.Token);
                }
                await CheckLoopbackAsync(root.FullName, port, deadline.Token);
            }
            finally
            {
                server.StandardInput.Close();
                try { await server.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
                catch (TimeoutException) { server.Kill(entireProcessTree: true); await server.WaitForExitAsync(); }
            }
        }
        finally
        {
            // Only remove files in this run's newly created fixture directory.
            foreach (var file in root.EnumerateFiles()) file.Delete();
            var remote = new DirectoryInfo(Path.Combine(root.FullName, "remote"));
            if (remote.Exists)
            {
                File.Delete(Path.Combine(remote.FullName, "agent-check.txt"));
                remote.Delete();
            }
            root.Delete();
        }
        Console.WriteLine("PASS: SSH.NET completes SSH and SFTP using the synthetic in-memory agent, with no password fallback");
    }

    private static async Task CheckLoopbackAsync(string root, int port, CancellationToken token)
    {
        // The test server generates this key afresh and accepts it as both the host and client public key.
        using var fixtureKey = new PrivateKeyFile(Path.Combine(root, "client.key"));
        var signingKey = fixtureKey.HostKeyAlgorithms.Single(a => a.Name == "rsa-sha2-512");
        var blob = signingKey.Data;
        var fingerprint = Fingerprint(blob);
        var signatures = 0;
        byte[] Respond(byte[] request)
        {
            if (request.SequenceEqual(Frame([11]))) return Frame(Identities(blob));
            // Sign the actual SSH.NET userauth payload from the wire, including the negotiated session ID.
            var prefix = Join([13], Field(blob));
            Require(request.AsSpan(4).StartsWith(prefix), "Sign only with the generated fixture key");
            var offset = 4 + prefix.Length;
            var length = BinaryPrimitives.ReadInt32BigEndian(request.AsSpan(offset));
            var data = request.AsSpan(offset + 4, length).ToArray();
            Require(request.SequenceEqual(Frame(Join(prefix, Field(data), UInt(4)))), "SSH.NET selected RSA SHA-512");
            Interlocked.Increment(ref signatures);
            return Frame(SignReply(signingKey.Sign(data)));
        }
        var agent = new SshAgentClient(_ => Task.FromResult<Stream>(new ReplyStream(Respond)));
        HostProfile Server(string username) => new() { Address = "127.0.0.1", Port = port, Username = username };
        bool Verify(HostKeyEventArgs key) => "SHA256:" + key.FingerPrintSHA256 == fingerprint;
        async Task<SshLogin> Login() => new() { AgentKey = await agent.OpenKeyAsync(fingerprint, token) };

        var untrusted = await Login();
        using ((IDisposable)untrusted.AgentKey!)
        using (var blocked = new SshSession(Server("publickey-only"), "", _ => false, login: untrusted))
        {
            try { await blocked.ConnectAsync(80, 24).WaitAsync(token); throw new Exception("Accepted an untrusted host"); }
            catch (SshConnectionException error) when (error.DisconnectReason == DisconnectReason.HostKeyNotVerifiable) { }
            Require(signatures == 0, "A rejected host never reaches the agent signer");
        }

        var sshLogin = await Login();
        using ((IDisposable)sshLogin.AgentKey!)
        using (var ssh = new SshSession(Server("publickey-only"), "", Verify, login: sshLogin))
        {
            var output = new StringBuilder();
            var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            const string marker = "agent-echo\n";
            ssh.Output += text =>
            {
                if (output.Append(text).ToString().Contains(marker, StringComparison.Ordinal)) received.TrySetResult();
                ssh.AcknowledgeOutput();
            };
            await ssh.ConnectAsync(80, 24).WaitAsync(token);
            Require(ssh.Write(marker), "Write to the SSH session after agent authentication");
            await received.Task.WaitAsync(token);
            Require(signatures == 1 && sshLogin.VerifiedFingerprint == fingerprint, "SSH completed a single agent signature");
        }

        File.WriteAllText(Path.Combine(root, "remote", "agent-check.txt"), "fixture");
        var sftpLogin = await Login();
        using ((IDisposable)sftpLogin.AgentKey!)
        using (var sftp = new SftpSession(Server("sftp"), "", Verify, login: sftpLogin))
        {
            var listing = await sftp.ConnectAsync().WaitAsync(token);
            Require(listing.Entries.Any(e => e.Name == "agent-check.txt"), "SFTP lists files after agent authentication");
            Require(signatures == 2 && sftpLogin.VerifiedFingerprint == fingerprint, "SFTP uses a new agent signature");
        }
        Require(new FileInfo(Path.Combine(root, "password-checks.bin")).Length == 0, "No password attempts were made");
    }
}
