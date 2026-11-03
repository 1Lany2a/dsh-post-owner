<#
在一个 **dsh GUI** 里点着测插件（沙箱数据，不碰你的真实账本）。

  .\tools\gui-test.ps1            # 一键：准备沙箱 → 启动 → 打开浏览器
  .\tools\gui-test.ps1 -Action restart   # 改完插件代码后重启（重新加载）
  .\tools\gui-test.ps1 -Action stop
  .\tools\gui-test.ps1 -Action status

它做的事：
  1. 复用 tools\isolated-run.ps1 建独立 DSH_HOME + 独立插件数据目录（隔离）
  2. 把真实 space 的 GUI 资产复制到沙箱 <home>\space（这样「工作台」页是新版而不是包内旧版）
  3. 账本只在**不存在时**建空本（重复跑保留你上次测出的数据）
  4. 起 dsh web，用**带 token 的 URL** 打开默认浏览器

第一次进 GUI 的路径：添加工作区 → 选 <Root>\workspace → 新建会话 → 右栏出现「体系」卡。
#>
param(
  [ValidateSet('start', 'stop', 'status', 'restart')]
  [string]$Action = 'start',
  [string]$Root = 'D:\dsh\Generated\2026-11-03\gui-test',
  [int]$Port = 9894,
  [string]$Profile = 'cleanroom',
  [string]$Plugin = 'D:\xiangmu\dsh-domain-role\plugins\dsh-domain-bridge',
  [string]$SpaceDir = 'D:\xiangmu\space',
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'isolated-run.ps1'
if (-not (Test-Path $runner)) { throw "缺 $runner（同目录应有三件套：isolated-run.ps1）" }

$env:DSH_HOME = Join-Path $Root '.dsh'
$env:DSH_DOMAIN_BRIDGE_HOME = Join-Path $Root 'bridge-home'
$log = Join-Path $Root 'web.log'

function Read-SharedLog([string]$Path) {
  if (-not (Test-Path $Path)) { return '' }
  try {
    $fs = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
    $text = $sr.ReadToEnd(); $sr.Close(); $fs.Close()
    return $text
  } catch { return '' }
}

function Get-GuiUrl {
  $text = Read-SharedLog $log
  if ($text -match '(http://127\.0\.0\.1:\d+/\?token=\S+)') { return $matches[1] }
  return $null
}

function Show-Checklist {
  Write-Host ''
  Write-Host '在 GUI 里这么点（工作区已预置，直接新建会话）：' -ForegroundColor Cyan
  Write-Host '  1. 新建会话 → 右栏出现「体系」卡（空账本是空态，这是对的）'
  Write-Host '  2. 点左下「指令」→ 能看到本插件的九条命令（5 条标着【已废弃 → 新入口】，这是 1.0 的口径）'
  Write-Host '  3. 输入 /initialize check → 只报告不写盘；再 /initialize → 真建骨架'
  Write-Host '  4. 输入 /post demo:asr → 空账本时它会如实拒绝（"你不是主会话"）——拒绝本身也是正确行为'
  Write-Host '  5. 想测 claim / release / terminate / board / send：先在设置里贴一次 API Key（只写沙箱），'
  Write-Host '     然后直接跟模型说「用 claim 认领 demo:asr」「board 看看有几个岗」——这些是**工具面**，只能模型调'
  Write-Host ''
  Write-Host '回看数据：右栏「体系」卡 + /board（模型面工具，可在会话里让我调）' -ForegroundColor DarkGray
  Write-Host '改完代码：.\tools\gui-test.ps1 -Action restart  （link: 安装，重启即生效，不用重装）' -ForegroundColor DarkGray
}

switch ($Action) {
  'start' {
    & $runner init -Root $Root -Profile $Profile -Plugin $Plugin | Out-Host

    # GUI 资产（工作台页要 space/*.html）：复制到沙箱，避免用到包内的旧版
    $spaceDst = Join-Path $env:DSH_DOMAIN_BRIDGE_HOME 'space'
    New-Item -ItemType Directory -Force -Path $spaceDst | Out-Null
    if (Test-Path $SpaceDir) {
      # ⚠️ 别写 `Get-ChildItem $dir -File -Include *.html`：PS 5.1 里 -Include 只在路径含通配符
      #    或配 -Recurse 时生效，那样会静默复制 0 个文件（实测踩过）。
      Get-ChildItem $SpaceDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in '.html', '.css' } |
        Copy-Item -Destination $spaceDst -Force
      Write-Host "[start] GUI 资产 ← $SpaceDir ($((Get-ChildItem $spaceDst -File).Count) 个文件)"
    } else {
      Write-Host "[start] 跳过 GUI 资产（$SpaceDir 不存在）" -ForegroundColor Yellow
    }

    # 账本：只在不存在时建空本
    $stateDir = Join-Path $env:DSH_DOMAIN_BRIDGE_HOME 'state'
    New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
    $book = Join-Path $stateDir 'posts.json'
    if (-not (Test-Path $book)) {
      $seed = '{"schemaVersion":2,"updatedAt":"' + (Get-Date).ToString('o') + '","seq":{},"posts":{}}'
      [System.IO.File]::WriteAllText($book, $seed, (New-Object System.Text.UTF8Encoding($false)))
      Write-Host '[start] 新建空账本（第一步请用 /register system 自举）'
    } else {
      Write-Host '[start] 沿用已有账本（要重来就删掉这个文件）'
    }

    $ws = Join-Path $Root 'workspace'
    New-Item -ItemType Directory -Force -Path $ws | Out-Null

    # 预置工作区：GUI 一打开就有得选，不用点「添加工作区」走原生目录选择器（那一步脚本点不了）。
    # 存储形状照抄真实 profile 的 storages\workspace.json：global.workspaceIds[] + tables.workspaces{id:{path,title,sessionIds,createdAt,updatedAt}}
    $wsStore = Join-Path $env:DSH_HOME 'storages\workspace.json'
    New-Item -ItemType Directory -Force -Path (Split-Path $wsStore) | Out-Null
    if (-not (Test-Path $wsStore)) {
      $empty = @{
        unit    = @{ name = 'workspace'; version = 2 }
        global  = @{ initialized = $true; workspaceIds = @(); archivedSessionIds = @() }
        tables  = @{ workspaces = @{} }
      }
      [System.IO.File]::WriteAllText($wsStore, ($empty | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
    }
    $store = Get-Content $wsStore -Raw -Encoding utf8 | ConvertFrom-Json
    if (-not $store.global.workspaceIds -or $store.global.workspaceIds.Count -eq 0) {
      $wid = [guid]::NewGuid().ToString()
      $now = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
      $store.global.workspaceIds = @($wid)
      $store.tables.workspaces | Add-Member -NotePropertyName $wid -NotePropertyValue ([pscustomobject]@{
          path = $ws; title = '插件测试'; sessionIds = @(); createdAt = $now; updatedAt = $now
        }) -Force
      # ⚠️ 必须无 BOM：PS 5.1 的 -Encoding utf8 会写 BOM，而 dsh 的 JSON 存储解析器会直接报
      #    "unit 'workspace': file is not valid JSON"（实测踩过，整个宿主起不来）。
      [System.IO.File]::WriteAllText($wsStore, ($store | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
      Write-Host "[start] 预置工作区：$ws"
    } else {
      Write-Host "[start] 已有 $($store.global.workspaceIds.Count) 个工作区（沿用）"
    }

    # 工具面（claim/release/terminate/board/send）只能由模型调 ⇒ 沙箱里没有 API Key 时点不出效果。
    # 不代用户复制凭据：只在启动时如实提示"要贴一次"。
    $cred = Join-Path $env:DSH_HOME '.credentials.yaml'
    $credOk = (Test-Path $cred) -and ((Get-Item $cred).Length -gt 200)
    if (-not $credOk) {
      Write-Host '[start] 沙箱还没有模型凭据：命令面（/initialize、/post…）可直接测；' -ForegroundColor Yellow
      Write-Host '        要测工具面（claim/release/terminate/board/send）请在该 GUI 的设置里贴一次 API Key（只写沙箱）。' -ForegroundColor Yellow
    }
    & $runner boot -Root $Root -Port $Port -Profile $Profile | Out-Host
    $url = Get-GuiUrl
    if (-not $url) { throw "没从日志里拿到带 token 的 URL（看 $log）" }
    if (-not $NoOpen) {
      Write-Host "[start] 打开浏览器：$url"
      Start-Process $url
    } else {
      Write-Host "[start] URL（-NoOpen）：$url"
    }
    Show-Checklist
  }

  'restart' {
    & $runner stop -Root $Root -Port $Port | Out-Host
    & $PSCommandPath -Action start -Root $Root -Port $Port -Profile $Profile -Plugin $Plugin -SpaceDir $SpaceDir -NoOpen:$NoOpen
  }

  'stop' { & $runner stop -Root $Root -Port $Port | Out-Host }

  'status' {
    $text = Read-SharedLog $log
    $url = Get-GuiUrl
    if (-not $text) { Write-Host "[status] 没在跑（日志为空）：$log"; break }
    # ⚠️ 先算进变量再打印：PowerShell 5.1 的分词器在 "$( ... '\( ...' ... )" 里会把
    #   单引号串中的 \( 当成转义，导致 "$(subexpression)缺少右)" —— 同一个坑在 isolated-run.ps1 也踩过。
    $loaded = [bool]($text -match 'loaded v\d+\.\d+\.\d+ \(tools:')
    $failed = [bool]($text -match 'apply failed')
    $cmdCount = ([regex]::Matches($text, 'registered command /')).Count
    $menu = [bool]($text -match 'command menu routes registered')
    $hub = [bool]($text -match 'hub routes registered')
    $shown = if ($url) { $url } else { '(未出现)' }
    Write-Host "[status] URL        : $shown"
    Write-Host "[status] 加载到底   : $loaded"
    Write-Host "[status] apply 失败 : $failed"
    Write-Host "[status] 命令数     : $cmdCount / 9"
    Write-Host "[status] 菜单路由   : $menu"
    Write-Host "[status] hub 路由   : $hub"
  }
}
