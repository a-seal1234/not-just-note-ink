# Renders og-source.html into site/assets/og-preview.jpg (1200x630, the link preview picture).
#   powershell -ExecutionPolicy Bypass -File design\og\render-og.ps1
# Chat apps cache the picture by its address: after a change, raise the ?v= in site/index.html (og:image, twitter:image).

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$work = Join-Path $env:TEMP 'ink-og-work'
New-Item -ItemType Directory -Force $work | Out-Null
$png = Join-Path $work 'og.png'
if (Test-Path $png) { Remove-Item $png }
$jpg = Join-Path $root 'site\assets\og-preview.jpg'
$url = ([Uri](Join-Path $PSScriptRoot 'og-source.html')).AbsoluteUri

# Screenshot at 2x, then scale down for clean edges.
& $edge --headless=new --disable-gpu --hide-scrollbars "--user-data-dir=$work\profile" `
  --window-size=1200,630 --force-device-scale-factor=2 "--screenshot=$png" $url | Out-Null
for ($i = 0; $i -lt 40 -and -not (Test-Path $png); $i++) { Start-Sleep -Milliseconds 250 }
Start-Sleep -Seconds 1

Add-Type -AssemblyName System.Drawing
$src = [Drawing.Image]::FromFile($png)
$dst = New-Object Drawing.Bitmap 1200, 630
$g = [Drawing.Graphics]::FromImage($dst)
$g.InterpolationMode = 'HighQualityBicubic'
$g.PixelOffsetMode = 'HighQuality'
$g.DrawImage($src, 0, 0, 1200, 630)
$codec = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$opts = New-Object Drawing.Imaging.EncoderParameters 1
$opts.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]93)
$dst.Save($jpg, $codec, $opts)
$g.Dispose(); $dst.Dispose(); $src.Dispose()
Write-Host "Rendered $jpg"
