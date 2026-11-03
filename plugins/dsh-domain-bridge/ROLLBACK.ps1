# ROLLBACK.ps1 — 回到「T14 准备完成」的已验证绿态
#
# 这份快照 = 2026-11-02 08:20 的插件树：23/23 套件 · 1935 用例全绿。
# 用途：T15 之后如果改坏了，整树回到这个已知好状态。
#
# ⚠️ 本脚本在 2026-11-02 已**实跑演练过一次**（见 docs/T14-准备记录.md）：
#    造一个标记文件 → 执行 → 标记被清掉、套件仍绿。
#
# 用法：pwsh -File "D:\rubbishbin\dsh\2026-11-02\T14-绿态\ROLLBACK.ps1"

$ErrorActionPreference = 'Stop'

$Snapshot = 'D:\rubbishbin\dsh\2026-11-02\T14-绿态'
$Target   = 'D:\xiangmu\dsh-domain-role\plugins\dsh-domain-bridge'

if (-not (Test-Path -LiteralPath $Snapshot)) { throw "绿态快照不存在：$Snapshot" }
if (-not (Test-Path -LiteralPath $Target))   { throw "目标插件树不存在：$Target" }
if ($Target -ne 'D:\xiangmu\dsh-domain-role\plugins\dsh-domain-bridge') {
    throw "目标路径不是预期插件树，拒绝执行：$Target"
}

Write-Host "回滚到 T14 绿态：$Snapshot  →  $Target"
robocopy $Snapshot $Target /MIR /XD projectlog node_modules /NFL /NDL /NJH /NJS /NP
$code = $LASTEXITCODE
if ($code -ge 8) { throw "robocopy 失败（退出码 $code），未完成回滚" }

Write-Host ""
Write-Host "已回到 T14 绿态。复核：cd `"$Target`"; node test/run-all.mjs   # 期望 23/23 · 1935"
Write-Host "部署树需另行同步（lib / test / bin）。"
