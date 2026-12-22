using System.Globalization;

namespace TermLume.Shared.Services;

// 只允许与打包工作流一致的三段数字及 beta.N / rc.N。正式版本高于同版本的所有预发布。
internal sealed record UpdateVersion(Version Core, int Stage = 2, int Sequence = 0) : IComparable<UpdateVersion>
{
    public bool IsPreview => Stage != 2;
    public override string ToString() => Core.ToString(3) + (Stage switch
    {
        0 => "-beta." + Sequence.ToString(CultureInfo.InvariantCulture),
        1 => "-rc." + Sequence.ToString(CultureInfo.InvariantCulture),
        _ => ""
    });

    public int CompareTo(UpdateVersion? other)
    {
        if (other is null) return 1;
        var core = Core.CompareTo(other.Core);
        if (core != 0) return core;
        return Stage != other.Stage ? Stage.CompareTo(other.Stage) : Sequence.CompareTo(other.Sequence);
    }

    public static UpdateVersion? ParseTag(string? tag)
    {
        if (tag is not { Length: >= 5 and <= 49 }) return null;
        var number = tag.StartsWith('v') ? tag[1..] : tag;
        var separator = number.IndexOf('-');
        var core = separator < 0 ? number : number[..separator];
        if (!Version.TryParse(core, out var version) || version.Build < 0 || version.Revision >= 0 ||
            version.ToString(3) != core) return null;
        if (separator < 0) return new(version);
        var suffix = number[(separator + 1)..].Split('.');
        if (suffix.Length != 2 || suffix[0] is not ("beta" or "rc") || suffix[1].Length is < 1 or > 9 ||
            suffix[1][0] == '0' || !int.TryParse(suffix[1], NumberStyles.None, CultureInfo.InvariantCulture, out var sequence)) return null;
        var value = new UpdateVersion(version, suffix[0] == "beta" ? 0 : 1, sequence);
        return value.ToString() == number ? value : null;
    }
}
