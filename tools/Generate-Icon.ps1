param()

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
$root = Split-Path $PSScriptRoot -Parent
$assets = Join-Path $root 'TermLume.Windows/Assets'
$source = Join-Path $assets 'TermLume.svg'
$svg = [IO.File]::ReadAllText($source).Trim()
[xml]$document = $svg

# The SVG uses paths filled by linear or radial gradients in a 256-unit viewBox.
# Render those same paths through WPF so the ICO and PNGs need no separate artwork.
$brushes = @{}
foreach ($node in $document.svg.defs.ChildNodes) {
    switch ($node.LocalName) {
        'linearGradient' {
            $brush = [Windows.Media.LinearGradientBrush]::new()
            $brush.StartPoint = [Windows.Point]::new($node.x1, $node.y1)
            $brush.EndPoint = [Windows.Point]::new($node.x2, $node.y2)
        }
        'radialGradient' {
            $brush = [Windows.Media.RadialGradientBrush]::new()
            $brush.Center = $brush.GradientOrigin = [Windows.Point]::new($node.cx, $node.cy)
            $brush.RadiusX = $brush.RadiusY = [double]$node.r
        }
        default { throw "Unsupported gradient: $($node.LocalName)" }
    }
    $brush.MappingMode = 'Absolute'
    foreach ($stop in $node.stop) {
        $color = [Windows.Media.ColorConverter]::ConvertFromString($stop.'stop-color')
        if ($stop.HasAttribute('stop-opacity')) { $color.A = [byte](255 * [double]$stop.'stop-opacity') }
        $brush.GradientStops.Add([Windows.Media.GradientStop]::new($color, [double]$stop.offset))
    }
    $brush.Freeze()
    $brushes[$node.id] = $brush
}

$art = [Windows.Media.DrawingVisual]::new()
$context = $art.RenderOpen()
$context.PushTransform([Windows.Media.ScaleTransform]::new(4, 4))
foreach ($path in $document.svg.path) {
    if ($path.fill -notmatch '^url\(#(\w+)\)$' -or !$brushes.ContainsKey($Matches[1])) { throw "Unknown fill: $($path.fill)" }
    $context.DrawGeometry($brushes[$Matches[1]], $null, [Windows.Media.Geometry]::Parse($path.d))
}
$context.Pop()
$context.Close()
$master = [Windows.Media.Imaging.RenderTargetBitmap]::new(1024, 1024, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
$master.Render($art)
$master.Freeze()

function Get-IconPngBytes([int]$size) {
    $bitmap = $master
    if ($size -lt 1024) {
        $visual = [Windows.Media.DrawingVisual]::new()
        [Windows.Media.RenderOptions]::SetBitmapScalingMode($visual, 'HighQuality')
        $drawing = $visual.RenderOpen()
        $drawing.DrawImage($master, [Windows.Rect]::new(0, 0, $size, $size))
        $drawing.Close()
        $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new($size, $size, 96, 96, [Windows.Media.PixelFormats]::Pbgra32)
        $bitmap.Render($visual)
    }
    $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $stream = [IO.MemoryStream]::new()
    try { $encoder.Save($stream); return ,$stream.ToArray() }
    finally { $stream.Dispose() }
}

$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$images = foreach ($size in $sizes) { Get-IconPngBytes $size }
[IO.File]::WriteAllBytes((Join-Path $assets 'TermLume-mac.png'), (Get-IconPngBytes 1024))
[IO.File]::WriteAllBytes((Join-Path $assets 'TermLume.png'), $images[-1])
$iconPath = Join-Path $assets 'TermLume.ico'
$file = [System.IO.File]::Create($iconPath)
$writer = [System.IO.BinaryWriter]::new($file)
$writer.Write([uint16]0)
$writer.Write([uint16]1)
$writer.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($index = 0; $index -lt $sizes.Count; $index++) {
    $dimension = if ($sizes[$index] -eq 256) { 0 } else { $sizes[$index] }
    $writer.Write([byte]$dimension)
    $writer.Write([byte]$dimension)
    $writer.Write([byte]0)
    $writer.Write([byte]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]32)
    $writer.Write([uint32]$images[$index].Length)
    $writer.Write([uint32]$offset)
    $offset += $images[$index].Length
}
foreach ($image in $images) { $writer.Write([byte[]]$image) }
$writer.Dispose()
Copy-Item -LiteralPath $source -Destination (Join-Path $root 'TermLume.Windows/Web/favicon.svg') -Force

# The loopback listener closes after login. Both icons must work without another request.
$callback = Join-Path $root 'TermLume.Shared/Resources/LoginCallback.html'
$html = [IO.File]::ReadAllText($callback)
$eol = if ($html.Contains([char]13)) { [Environment]::NewLine } else { [string][char]10 }
$brand = $svg.Replace('<svg ', '<svg class="brand-mark" aria-hidden="true" ') -replace '\r?\n', ($eol + '        ')
$favicon = [Convert]::ToBase64String($images[$sizes.IndexOf(32)])
if ($html -notmatch '<svg class="brand-mark"' -or $html -notmatch '<link rel="icon"') { throw 'Missing callback icon slots' }
$html = $html -replace '(?s)<svg class="brand-mark".*?</svg>', $brand
$html = $html -replace '<link rel="icon" [^>]+>', ('<link rel="icon" href="data:image/png;base64,' + $favicon + '">')
[IO.File]::WriteAllText($callback, $html, [Text.UTF8Encoding]::new($false))
Write-Output "Generated $iconPath with $($sizes.Count) sizes, PNGs, and web icons."
