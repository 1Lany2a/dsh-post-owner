<#
隔离测试：在**独立的 DSH_HOME + 独立插件数据目录**里跑一套真的 dsh web，
装本仓库的插件，验证「干净机器上装得上、能加载、不碰真实数据」。

  .\isolated-run.ps1 init     # 建 profile + 装插件（link: 本仓库）+ 打印组合后的配置
  .\isolated-run.ps1 boot     # 后台起 dsh web（独立端口），打印带 token 的 URL
  .\isolated-run.ps1 status   # 读日志：插件加载行 / 九条命令 / 路由 / URL
  .\isolated-run.ps1 stop     # 停掉

参数都可覆盖：-Root <沙箱目录> -Port <端口> -Profile <profile 名> -Plugin <插件目录>

⚠️ 三个 env 缺一不可（这是本机实测出来的）：
  DSH_HOME               → 宿主自己的 profiles/sessions/credentials 全落沙箱（profile 隔离）
  DSH_DOMAIN_BRIDGE_HOME → 本插件的账本/状态目录（bridgeHome() 读它；**它不看 DSH_HOME**，
                           所以只设 DSH_HOME 时插件仍会写真实家目录 —— 这是最容易漏的一格）
  （可选）DSH_SYSTEM_ROOT → 体系根；不设就是"未配置"，/initialize 会如实报未配置
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('init', 'boot', 'status', 'stop')]
  [string]$Action = 'status',
  [string]$Root = 'D:\dsh\Generated\2026-11-03\isolated',
  [int]$Port = 9894,
  [string]$Profile = 'cleanroom',
  [string]$Plugin = 'D:\xiangmu\dsh-domain-role\plugins\dsh-domain-bridge'
)

$ErrorActionPreference = 'Stop'
$env:DSH_HOME = Join-Path $Root '.dsh'
$env:DSH_DOMAIN_BRIDGE_HOME = Join-Path $Root 'bridge-home'
$prof = Join-Path $env:DSH_HOME "profiles\$Profile"
$log = Join-Path $Root 'web.log'
$bootCmd = Join-Path $Root 'boot.cmd'

function Read-SharedLog([string]$Path) {
  if (-not (Test-Path $Path)) { return '' }
  try {
    $fs = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
    $text = $sr.ReadToEnd(); $sr.Close(); $fs.Close()
    return $text
  } catch { return '' }
}

switch ($Action) {
  'init' {
    New-Item -ItemType Directory -Force -Path $env:DSH_HOME, $env:DSH_DOMAIN_BRIDGE_HOME | Out-Null
    Write-Host "[init] DSH_HOME=$env:DSH_HOME"
    Write-Host "[init] DSH_DOMAIN_BRIDGE_HOME=$env:DSH_DOMAIN_BRIDGE_HOME"
    # 1) 从随包模板建 profile（--dump-config 让它建完就退出，不起服务）。
    #    ⚠️ 已存在时**不能再传 --from-default-profile**：模板初始化只允许一次，第二次直接报错退出。
    if (Test-Path $prof) {
      Write-Host "[init] profile=$Profile 已存在，跳过模板初始化"
    } else {
      dsh --profile $Profile --from-default-profile web --dump-config | Out-Null
    }
    # 2) 装插件（link: 指向本仓库；改代码后重启即生效，不用重装）
    dsh plugin --profile $Profile add "link:$Plugin" | Out-Null
    # 3) 证明它真的进了组合后的配置树
    $tree = dsh --profile $Profile --dump-config 2>&1 | Out-String
    if ($tree -notmatch 'dsh-post-owner') { throw "插件没进 profile 的组合树（profile=$Profile）" }
    $pkgName = (Get-Content (Join-Path $Plugin 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).name
    Write-Host "[init] ok：profile=$Profile 已装 $pkgName（link: $Plugin）"
  }

  'boot' {
    if (-not (Test-Path $prof)) { throw "profile 不存在：$prof（先跑 .\isolated-run.ps1 init）" }
    Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      ForEach-Object { throw "端口 $Port 已被占用（PID $($_.OwningProcess)）——先 stop 或换 -Port" }
    # 用 cmd 重定向：PowerShell 的 *> 会缓冲，日志在进程活着时读不到内容。
    @(
      '@echo off'
      "set DSH_HOME=$env:DSH_HOME"
      "set DSH_DOMAIN_BRIDGE_HOME=$env:DSH_DOMAIN_BRIDGE_HOME"
      # ⚠️ 顺序有讲究：`dsh web --profile X` 和 `dsh --profile X web` 都会被 rejected；
      # 自定义 profile 只能 `dsh --profile X <app 自己的 flags>`。
      "dsh --profile $Profile --port $Port --no-open > `"$log`" 2>&1"
    ) | Set-Content -Path $bootCmd -Encoding ascii
    if (Test-Path $log) { Remove-Item $log -Force -ErrorAction SilentlyContinue }
    Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$bootCmd`"" -WindowStyle Hidden
    # 等它把带 token 的 URL 打出来（最多 40s）
    $deadline = (Get-Date).AddSeconds(40)
    do {
      Start-Sleep -Milliseconds 800
      $text = Read-SharedLog $log
    } while ($text -notmatch 'http://' -and (Get-Date) -lt $deadline)
    if ($text -notmatch '(http://127\.0\.0\.1:\d+/\?token=\S+)') { throw "40 秒内没等到带 token 的 URL；日志：$text" }
    Write-Host "[boot] $($matches[1])"
  }

  'status' {
    $text = Read-SharedLog $log
    if (-not $text) { Write-Host "[status] 日志为空或不存在：$log"; break }
    $url = if ($text -match '(http://127\.0\.0\.1:\d+/\?token=\S+)') { $matches[1] } else { '(未出现)' }
    $loaded = [bool]($text -match 'loaded v\d+\.\d+\.\d+ \(tools:')
    $applyFailed = [bool]($text -match 'apply failed')
    $cmds = ([regex]::Matches($text, 'registered command /')).Count
    $menu = [bool]($text -match 'command menu routes registered')
    $hub = [bool]($text -match 'hub routes registered')
    Write-Host "[status] URL        : $url"
    Write-Host "[status] 加载到底   : $loaded   （apply 的最后一句；false = 中途被异常截断）"
    Write-Host "[status] apply 失败 : $applyFailed"
    Write-Host "[status] 命令数     : $cmds / 9"
    Write-Host "[status] 菜单路由   : $menu"
    Write-Host "[status] hub 路由   : $hub"
    if ($text -match '\[dsh-domain-bridge\] loaded v[^(]*\(([^)]*)\)') {
      Write-Host "[status] 工具       : $($matches[1])"
    }
  }

  'stop' {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $conns) { Write-Host "[stop] 端口 $Port 没有监听进程（本来就没在跑）"; break }
    foreach ($c in $conns) {
      $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      Write-Host "[stop] 结束 PID $($c.OwningProcess) ($($p.ProcessName))"
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 2
    Write-Host "[stop] done"
  }
}
