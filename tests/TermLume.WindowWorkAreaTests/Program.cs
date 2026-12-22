using System.Windows;
using TermLume.Windows.Platform;

// No real display configuration, native window, WebView2 or account is required.
var minimum = new Size(1060, 680);
void Check(string name, double scale, Int32Rect work, Int32Rect current, Size expectedMin, Int32Rect expected)
{
    var (min, bounds) = WindowWorkArea.FitBounds(minimum, new DpiScale(scale, scale), work, current);
    if (min != expectedMin || bounds != expected)
        throw new InvalidOperationException($"{name}: expected {expectedMin} / {expected}, got {min} / {bounds}");
}

var fullHd = new Int32Rect(0, 0, 1920, 1000);
var small = new Int32Rect(0, 0, 1366, 728);
var ordinary = new Int32Rect(120, 80, 1440, 900);

Check("200% with bottom taskbar", 2, fullHd, new(-480, -400, 2880, 1800), new(960, 500), fullHd);
Check("1366 x 768", 1, small, new(-37, -86, 1440, 900), minimum, small);
Check("secondary display to the left, 150%", 1.5, new(-2500, -300, 2500, 1300),
    new(-1600, -300, 2160, 1350), minimum, new(-2160, -300, 2160, 1300));
Check("125% with top taskbar", 1.25, new(0, 47, 1280, 753),
    new(-260, -200, 1800, 1125), new(1024, 602), new(0, 47, 1280, 753));
Check("already fits", 1, fullHd, ordinary, minimum, ordinary);
Check("restore original minimum on larger display", 1, fullHd, new(120, 40, 960, 500),
    minimum, new(120, 40, 1060, 680));
Console.WriteLine("Window work area checks passed.");
