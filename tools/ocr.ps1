# 用 Windows 自带的 OCR（Windows.Media.Ocr）识别一张图片里的文字，输出 UTF-8 JSON：
#   {"ok":true,"lang":"zh-Hans-CN","text":"…","lines":["…"]}  或  {"ok":false,"error":"…"}
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File ocr.ps1 -Path <png> [-Lang zh-Hans-CN|ja|en-US]
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Lang = 'zh-Hans-CN'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Write-Result($obj) { [Console]::Out.Write(($obj | ConvertTo-Json -Compress -Depth 4)) }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

  # PowerShell 5.1 不能直接 await WinRT 异步操作：借 AsTask 把 IAsyncOperation<T> 转成 Task<T>
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  function Wait-Op($op, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    $null = $task.Wait(-1)
    $task.Result
  }

  $full = (Resolve-Path -LiteralPath $Path).ProviderPath
  $file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
  $stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  } finally { $stream.Dispose() }

  $language = [Windows.Globalization.Language]::new($Lang)
  if (-not [Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($language)) {
    $have = ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object LanguageTag) -join ', '
    Write-Result @{ ok = $false; error = "系统没有安装 $Lang 的文字识别语言包（已安装：$have）" }
    exit 0
  }
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
  if ($bitmap.PixelWidth -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension -or $bitmap.PixelHeight -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) {
    Write-Result @{ ok = $false; error = "选区太大（上限 $([Windows.Media.Ocr.OcrEngine]::MaxImageDimension) 像素），请框小一点" }
    exit 0
  }
  $result = Wait-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

  # 中文、日文识别结果会在每个字之间插空格：去掉两个 CJK 字符之间的空格，英文单词间的空格保留
  $cjk = '[　-ヿ㐀-䶿一-鿿＀-￯]'
  $lines = @($result.Lines | ForEach-Object {
    $t = $_.Text
    if ($Lang -ne 'en-US') { $t = [regex]::Replace($t, "(?<=$cjk) +(?=$cjk)", '') }
    $t
  })
  Write-Result @{ ok = $true; lang = $Lang; text = ($lines -join "`n"); lines = $lines }
} catch {
  Write-Result @{ ok = $false; error = "文字识别失败：$($_.Exception.Message)" }
}
