using System.Globalization;
using System.Text;
using Renci.SshNet;
using Renci.SshNet.Common;

namespace TermLume.Shared.Services;

public sealed partial class SshSession
{
    internal const string MonitorDisconnected = "SSH 会话已断开，无法读取服务器状态。";
    internal const string MonitorBusy = "正在读取服务器状态，请稍后重试。";
    private const string MonitorTimeout = "读取服务器状态超时，请检查连接后重试。";
    private const string MonitorUnavailable = "无法读取服务器状态。请确认目标是 Linux，允许 SSH 执行命令，并可读取 /proc 和运行 awk、df。";
    private const string InvalidMonitorData = "服务器返回的监控数据无效或过长。";
    private const int MonitorOutputLimit = 4096;
    private int probeRunning;

    // 每次采样使用独立的 SSH exec 通道，不向 PTY 输入，不拼接任何来自页面或主机配置的参数。
    // 两次计数取差，使用服务器运行时间修正采样间隔。网络统计排除回环，磁盘只读根文件系统。
    private const string LinuxProbe = """
        PATH=/usr/bin:/bin
        LC_ALL=C
        export PATH LC_ALL
        [ "$(uname -s)" = Linux ] || exit 1
        sample() {
          awk '
            FILENAME=="/proc/stat" && $1=="cpu" {
              total=$2+$3+$4+$5+$6+$7+$8+$9
              idle=$5+$6
            }
            FILENAME=="/proc/uptime" { ts=$1*100 }
            FILENAME=="/proc/net/dev" && FNR>2 {
              sub(/:/," ")
              if ($1!="lo") { rx+=$2; tx+=$10 }
            }
            END { printf "%.0f %.0f %.0f %.0f %.0f\n",ts,total,idle,rx,tx }
          ' /proc/stat /proc/uptime /proc/net/dev || exit 1
        }
        sample
        sleep 1 || exit 1
        sample
        awk '$1=="MemTotal:"{t=$2} $1=="MemAvailable:"{a=$2} END{if(t>0 && a!="")print t,a}' /proc/meminfo || exit 1
        df -Pk / | awk 'NR==2 {print $(NF-4),$(NF-3)}'
        """;

    internal sealed record ServerSample(double CpuPercent, long MemoryUsedKiB, long MemoryTotalKiB,
        long DiskUsedKiB, long DiskTotalKiB, double? ReceiveRate, double? SendRate);

    internal async Task<ServerSample> ReadMonitorAsync(CancellationToken cancellation)
    {
        if (shell is null || lifetime.IsCancellationRequested || !client.IsConnected)
            throw new InvalidOperationException(MonitorDisconnected);
        if (Interlocked.Exchange(ref probeRunning, 1) != 0) throw new InvalidOperationException(MonitorBusy);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation, lifetime.Token);
        deadline.CancelAfter(TimeSpan.FromSeconds(8));
        var token = deadline.Token;
        // SSH.NET 在通道打开和释放时可同步等待。超时后仍由工作线程清理，清理结束前不叠加请求。
        var work = Task.Run(async () =>
        {
            try { return await ExecuteProbeAsync(token).ConfigureAwait(false); }
            catch (Exception error) when (error is not OutOfMemoryException && token.IsCancellationRequested) { return null; }
            finally { Volatile.Write(ref probeRunning, 0); }
        });
        try
        {
            return await work.WaitAsync(token).ConfigureAwait(false) ?? throw new OperationCanceledException(token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            cancellation.ThrowIfCancellationRequested();
            if (lifetime.IsCancellationRequested) throw new InvalidOperationException(MonitorDisconnected);
            throw new TimeoutException(MonitorTimeout);
        }
        catch (Exception error) when (error is SshException or IOException or InvalidOperationException or System.Net.Sockets.SocketException)
        {
            throw new IOException(lifetime.IsCancellationRequested ? MonitorDisconnected : MonitorUnavailable, error);
        }
    }

    private async Task<ServerSample> ExecuteProbeAsync(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        using var command = client.CreateCommand(LinuxProbe.ReplaceLineEndings("\n"), Encoding.ASCII);
        bool oversized() => command.OutputStream.Length + command.ExtendedOutputStream.Length > MonitorOutputLimit;
        // ExecuteAsync 在返回 Task 前会等待服务器接受 exec。此期间也检查两个输出流和取消信号。
        var execution = Task.Run(() => command.ExecuteAsync(CancellationToken.None), token);
        while (!execution.IsCompleted)
        {
            if (token.IsCancellationRequested || oversized())
            {
                try { command.CancelAsync(millisecondsTimeout: 0); }
                catch (InvalidOperationException) { /* 通道尚未就绪或已经结束。 */ }
                _ = execution.ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
                token.ThrowIfCancellationRequested();
                throw new InvalidDataException(InvalidMonitorData);
            }
            await Task.Delay(20).ConfigureAwait(false);
        }
        await execution.ConfigureAwait(false);
        token.ThrowIfCancellationRequested();
        if (oversized()) throw new InvalidDataException(InvalidMonitorData);
        if (command.ExitStatus != 0 || command.ExtendedOutputStream.Length != 0)
            throw new InvalidDataException(MonitorUnavailable);
        // 严格限制向解析器交付的长度。错误文本、设备名和原始输出不进入 UI、日志或同步。
        var bytes = new byte[(int)command.OutputStream.Length];
        command.OutputStream.ReadExactly(bytes);
        return ParseMonitorSample(Encoding.ASCII.GetString(bytes));
    }

    internal static ServerSample ParseMonitorSample(string text)
    {
        var lines = text.TrimEnd('\r', '\n').Split('\n');
        if (lines.Length != 4) throw new InvalidDataException(MonitorUnavailable);
        static long[] Numbers(string line, int count)
        {
            var fields = line.TrimEnd('\r').Split(' ');
            if (fields.Length != count) throw new InvalidDataException(InvalidMonitorData);
            var result = new long[count];
            for (var i = 0; i < count; i++)
                if (!long.TryParse(fields[i], NumberStyles.None, CultureInfo.InvariantCulture, out result[i]))
                    throw new InvalidDataException(InvalidMonitorData);
            return result;
        }
        var before = Numbers(lines[0], 5);
        var after = Numbers(lines[1], 5);
        var memory = Numbers(lines[2], 2);
        var disk = Numbers(lines[3], 2);
        var elapsed = after[0] - before[0];
        var total = after[1] - before[1];
        var idle = after[2] - before[2];
        if (elapsed is < 1 or > 800 || total <= 0 || idle < 0 || idle > total ||
            memory[0] == 0 || memory[1] > memory[0] || disk[0] == 0 || disk[1] > disk[0])
            throw new InvalidDataException(InvalidMonitorData);

        // 网卡移除或计数器回绕时，该方向本轮没有可用速率。
        double? Rate(int index) => after[index] < before[index] ? null : (after[index] - before[index]) * 100d / elapsed;
        return new(100d * (total - idle) / total, memory[0] - memory[1], memory[0], disk[1], disk[0], Rate(3), Rate(4));
    }
}
