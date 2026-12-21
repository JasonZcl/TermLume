using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using Org.BouncyCastle.Crypto.Parameters;
using Org.BouncyCastle.Crypto.Signers;
using Org.BouncyCastle.Security;
using Renci.SshNet;
using Renci.SshNet.Common;
using TermLume.Shared.Services;

/// <summary>Exercise SSH.NET against in-memory RFC 9987 frames, never the user's system agent.</summary>
internal static partial class AgentTests
{
    public static async Task RunAsync()
    {
        var key = new Ed25519PrivateKeyParameters(new SecureRandom());
        var ed = Join(Text("ssh-ed25519"), Field(key.GeneratePublicKey().GetEncoded()));
        var fp = Fingerprint(ed);
        Require(SshAgent.IsValidFingerprint(fp), "Canonical SHA256 fingerprint");
        foreach (var invalid in new[] { null, "", fp + "=", fp[7..], "MD5:" + fp[7..], fp[..^1] + "B", fp + "\n" })
            Require(!SshAgent.IsValidFingerprint(invalid), "Reject noncanonical fingerprint");

        var unsupported = Join(Text("ssh-dss"), Text("unused"));
        var weakRsa = Join(Text("ssh-rsa"), Integer([1, 0, 1]), Integer(new byte[128]));
        var list = new Fixture(Identities(unsupported, ed, weakRsa, ed));
        var keys = await list.Client.ListKeysAsync(default);
        Require(keys.Count == 1 && keys[0] == new SshAgentKey("ssh-ed25519", fp), "Filter unsupported and duplicate keys");
        Require(list.Requests.Single().SequenceEqual(Frame([11])), "Agent receives only a list request");
        await RejectAsync(() => list.Client.OpenKeyAsync("", default));
        Require(list.Requests.Count == 1, "Missing binding is rejected before opening a stream");
        await RejectAsync(() => new Fixture(Identities(ed)).Client.OpenKeyAsync(Fingerprint(unsupported), default));
        await RejectAsync(() => new Fixture(Identities(unsupported, weakRsa)).Client.ListKeysAsync(default));

        var data = UserAuth("ssh-ed25519", ed);
        var signer = new Ed25519Signer();
        signer.Init(true, key);
        signer.BlockUpdate(data, 0, data.Length);
        var edSignature = Signature("ssh-ed25519", signer.GenerateSignature());
        await CheckSignatureAsync(ed, "ssh-ed25519", 0, edSignature);

        using (var rsa = RSA.Create(2048))
        {
            var p = rsa.ExportParameters(false);
            var blob = Join(Text("ssh-rsa"), Integer(p.Exponent!), Integer(p.Modulus!));
            foreach (var (name, flags, hash) in new[] {
                ("rsa-sha2-512", 4u, HashAlgorithmName.SHA512), ("rsa-sha2-256", 2u, HashAlgorithmName.SHA256) })
            {
                var signature = rsa.SignData(UserAuth(name, blob), hash, RSASignaturePadding.Pkcs1);
                await CheckSignatureAsync(blob, name, flags, Signature(name, signature));
            }
            var rejected = new Fixture(Identities(blob), SignReply(Signature("ssh-rsa", [42])));
            var source = await rejected.Client.OpenKeyAsync(Fingerprint(blob), default);
            using var lease = (IDisposable)source;
            Require(source.HostKeyAlgorithms.Select(a => a.Name).SequenceEqual(["rsa-sha2-512", "rsa-sha2-256"]), "Only RSA SHA-2");
            await RejectAsync(() => Task.FromResult(source.HostKeyAlgorithms.First().Sign(UserAuth("rsa-sha2-512", blob))));
        }

        foreach (var (curve, id, hash) in new[] {
            (ECCurve.NamedCurves.nistP256, "nistp256", HashAlgorithmName.SHA256),
            (ECCurve.NamedCurves.nistP384, "nistp384", HashAlgorithmName.SHA384),
            (ECCurve.NamedCurves.nistP521, "nistp521", HashAlgorithmName.SHA512) })
        {
            using var ec = ECDsa.Create(curve);
            var name = "ecdsa-sha2-" + id;
            var q = ec.ExportParameters(false).Q;
            var blob = Join(Text(name), Text(id), Field(Join([4], q.X!, q.Y!)));
            var parts = ec.SignData(UserAuth(name, blob), hash, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
            var width = parts.Length / 2;
            await CheckSignatureAsync(blob, name, 0, Signature(name, Join(Integer(parts[..width]), Integer(parts[width..]))));
        }

        foreach (var reply in new[] { new byte[] { 5 }, SignReply(Signature("ssh-ed25519", new byte[64])), SignReply([0, 0, 0, 255]) })
        {
            var fixture = new Fixture(Identities(ed), reply);
            var source = await fixture.Client.OpenKeyAsync(fp, default);
            using var lease = (IDisposable)source;
            var algorithm = source.HostKeyAlgorithms.Single();
            await RejectAsync(() => Task.FromResult(algorithm.Sign(UserAuth("ssh-ed25519", unsupported))));
            Require(fixture.Requests.Count == 1, "Do not sign a request for a different public key");
            await RejectAsync(() => Task.FromResult(algorithm.Sign(data)));
        }

        foreach (var frame in new[] { UInt(0), UInt(uint.MaxValue), Frame([5]), Frame([14]), Frame(Join([12], UInt(257))),
            Frame(Join([12], UInt(1), UInt(uint.MaxValue))), Frame(Join(Identities(ed), [1])), Join(UInt(4), [12]) })
            await RejectAsync(() => new SshAgentClient(_ => Task.FromResult<Stream>(new ReplyStream(frame, []))).ListKeysAsync(default));

        var stalled = new SshAgentClient(async ct =>
        {
            await Task.Delay(Timeout.Infinite, ct);
            throw new InvalidOperationException("Unexpected deadline completion");
        }, TimeSpan.FromMilliseconds(40));
        await RejectAsync(() => stalled.ListKeysAsync(default).WaitAsync(TimeSpan.FromSeconds(2)));
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        try { await stalled.ListKeysAsync(cancelled.Token); throw new Exception("Ignored cancellation"); }
        catch (OperationCanceledException) { }

        var python = Environment.GetEnvironmentVariable("TERMLUME_TEST_PYTHON");
        if (!string.IsNullOrWhiteSpace(python)) await RunLoopbackAsync(python);
    }

    private static async Task CheckSignatureAsync(byte[] blob, string name, uint flags, byte[] signature)
    {
        var fixture = new Fixture(Identities(blob), SignReply(signature));
        var source = await fixture.Client.OpenKeyAsync(Fingerprint(blob), default);
        using var lease = (IDisposable)source;
        using var method = new PrivateKeyAuthenticationMethod("test", source);
        var algorithm = method.KeyFiles.Single().HostKeyAlgorithms.Single(a => a.Name == name);
        var data = UserAuth(name, blob);
        Require(algorithm.Data.SequenceEqual(blob), "Preserve the selected SSH public key blob");
        Require(algorithm.Sign(data).SequenceEqual(signature), "Return the verified SSH signature: " + name);
        Require(fixture.Requests[1].SequenceEqual(Frame(Join([13], Field(blob), Field(data), UInt(flags)))), "Exact agent signing flags: " + name);
        lease.Dispose();
        try { algorithm.Sign(data); throw new Exception("Disposed agent key still signed data"); }
        catch (OperationCanceledException) { }
    }

    private sealed class Fixture(params byte[][] replies)
    {
        public List<byte[]> Requests { get; } = [];
        public SshAgentClient Client => new(_ => Task.FromResult<Stream>(new ReplyStream(Frame(replies[Requests.Count]), Requests)));
    }

    private sealed class ReplyStream(Func<byte[], byte[]> respond) : MemoryStream
    {
        public ReplyStream(byte[] response, List<byte[]> requests)
            : this(request => { requests.Add(request); return response; }) { }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Write(respond(buffer.ToArray()));
            Position = 0;
            return ValueTask.CompletedTask;
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            base.ReadAsync(buffer[..Math.Min(7, buffer.Length)], cancellationToken);
    }

    private static async Task RejectAsync(Func<Task> run)
    {
        try { await run(); }
        catch (SshAuthenticationException) { return; }
        throw new Exception("Expected SSH Agent request to fail");
    }

    private static void Require(bool condition, string message) { if (!condition) throw new Exception(message); }
    private static byte[] UInt(uint value) { var bytes = new byte[4]; BinaryPrimitives.WriteUInt32BigEndian(bytes, value); return bytes; }
    private static byte[] Join(params byte[][] values) => values.SelectMany(x => x).ToArray();
    private static byte[] Frame(byte[] value) => Join(UInt((uint)value.Length), value);
    private static byte[] Field(byte[] value) => Frame(value);
    private static byte[] Text(string value) => Field(Encoding.ASCII.GetBytes(value));
    private static byte[] Integer(byte[] bytes)
    {
        var magnitude = bytes.AsSpan().TrimStart((byte)0);
        return Field(!magnitude.IsEmpty && magnitude[0] >= 128 ? [0, .. magnitude] : magnitude.ToArray());
    }
    private static byte[] Identities(params byte[][] blobs) => Join([12], UInt((uint)blobs.Length),
        Join(blobs.Select(blob => Join(Field(blob), Text("fixture-comment"))).ToArray()));
    private static byte[] UserAuth(string name, byte[] blob) => Join(Field(new byte[32]), [50], Text("test"),
        Text("ssh-connection"), Text("publickey"), [1], Text(name), Field(blob));
    private static byte[] Signature(string name, byte[] signature) => Join(Text(name), Field(signature));
    private static byte[] SignReply(byte[] signature) => Join([14], Field(signature));
    private static string Fingerprint(byte[] key) => "SHA256:" + Convert.ToBase64String(SHA256.HashData(key)).TrimEnd('=');
}
