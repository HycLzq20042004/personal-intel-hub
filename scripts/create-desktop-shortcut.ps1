$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$scriptsDir = $PSScriptRoot
$projectRoot = Split-Path -Parent $scriptsDir
$icoPath = Join-Path $scriptsDir 'intel-center.ico'
$vbsPath = Join-Path $scriptsDir 'open-intel-center.vbs'
$appName = -join ([char]0x4E2A, [char]0x4EBA, [char]0x60C5, [char]0x62A5, [char]0x4E2D, [char]0x5FC3)
$desktopDir = [Environment]::GetFolderPath('Desktop')
$desktopLnk = Join-Path $desktopDir ($appName + '.lnk')

# 1. Render crisp 256x256 emerald green "i." brand icon
$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

$bgPath = New-RoundedRectPath 14 14 228 228 52
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Point(14, 14)),
    (New-Object System.Drawing.Point(242, 242)),
    ([System.Drawing.Color]::FromArgb(255, 42, 122, 88)),
    ([System.Drawing.Color]::FromArgb(255, 25, 78, 56))
)
$g.FillPath($bgBrush, $bgPath)

# Subtle editorial warm border
$borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, 233, 241, 233), 6)
$g.DrawPath($borderPen, $bgPath)

# Subtle radar rings in background
$ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(32, 255, 255, 255), 3)
$g.DrawEllipse($ringPen, 48, 48, 160, 160)
$g.DrawEllipse($ringPen, 78, 78, 100, 100)

# Italic Georgia "i." monogram
$font = New-Object System.Drawing.Font("Georgia", 148, [System.Drawing.FontStyle]::Italic, [System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 250, 252, 249))
$g.DrawString("i.", $font, $textBrush, (New-Object System.Drawing.RectangleF(6, 6, 248, 242)), $sf)

# Subtle terracotta signal dot (top-right)
$dotGlow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(85, 235, 130, 82))
$g.FillEllipse($dotGlow, 178, 36, 40, 40)
$dotCore = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 235, 130, 82))
$g.FillEllipse($dotCore, 188, 46, 20, 20)

# Encode as PNG inside ICO container
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $ms.ToArray()
$ms.Dispose()
$g.Dispose()
$bmp.Dispose()

$icoStream = [System.IO.File]::Open($icoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($icoStream)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]1)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([Byte]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]32)
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)
$bw.Write($pngBytes)
$bw.Close()
$icoStream.Close()

# 2. Create Desktop Shortcut
$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($desktopLnk)
$sc.TargetPath = "C:\Windows\System32\wscript.exe"
$sc.Arguments = "`"$vbsPath`""
$sc.WorkingDirectory = $projectRoot
$sc.IconLocation = "$icoPath,0"
$sc.Description = "$appName (Personal Intelligence Center - http://127.0.0.1:8765)"
$sc.Save()

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Write-Output "ICON_CREATED: $icoPath ($((Get-Item $icoPath).Length) bytes)"
Write-Output "SHORTCUT_CREATED: $desktopLnk"
$verify = $wsh.CreateShortcut($desktopLnk)
Write-Output "VERIFY_TARGET: $($verify.TargetPath)"
Write-Output "VERIFY_ARGS: $($verify.Arguments)"
Write-Output "VERIFY_WORKDIR: $($verify.WorkingDirectory)"
Write-Output "VERIFY_ICON: $($verify.IconLocation)"
