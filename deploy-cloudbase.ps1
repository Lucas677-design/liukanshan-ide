param(
    [string]$ServiceName = 'liukanshan',
    [int]$Port = 8080,
    [int]$MinNum = 0,
    [int]$MaxNum = 2,
    [switch]$NoWait
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$envFile = Join-Path $root '.cloudbase.env'

if (-not (Test-Path $envFile)) {
    Write-Host "缺少配置文件: $envFile" -ForegroundColor Red
    Write-Host "请复制 .cloudbase.env.example 为 .cloudbase.env，填好 SecretId / SecretKey / 环境ID"
    exit 1
}

# 读取 KEY=VALUE（不打印任何值）
Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$') {
        $name = $matches[1]
        $value = $matches[2].Trim().Trim('"').Trim("'")
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }
}

$secretId = $env:TENCENTCLOUD_SECRET_ID
$secretKey = $env:TENCENTCLOUD_SECRET_KEY
$envId = $env:TCB_ENV_ID

if (-not $secretId -or -not $secretKey) {
    Write-Host "缺少 TENCENTCLOUD_SECRET_ID 或 TENCENTCLOUD_SECRET_KEY" -ForegroundColor Red
    exit 1
}

$tcb = Join-Path $root '_deploy\cli\node_modules\@cloudbase\cli\bin\tcb'
if (-not (Test-Path $tcb)) {
    Write-Host "CloudBase CLI 未安装。执行：" -ForegroundColor Red
    Write-Host '  cd _deploy\cli; npm install @cloudbase/cli --ignore-scripts --omit=optional'
    exit 1
}
$node = (Get-Command node).Source

Write-Host "== 1/3 登录腾讯云（密钥不显示）==" -ForegroundColor Cyan
& $node $tcb login --apiKeyId $secretId --apiKey $secretKey --json
if ($LASTEXITCODE -ne 0) { Write-Host "登录失败，检查密钥或权限" -ForegroundColor Red; exit 1 }

if (-not $envId) {
    Write-Host "== 2/3 未配置 TCB_ENV_ID，先列出现有环境 ==" -ForegroundColor Cyan
    & $node $tcb env list --json
    Write-Host ""
    Write-Host "把上面某个环境 ID 填进 .cloudbase.env 的 TCB_ENV_ID，再重跑本脚本。" -ForegroundColor Yellow
    Write-Host "还没有环境？执行：node `"$tcb`" env create --help 查看套餐后创建。" -ForegroundColor Yellow
    exit 0
}

$src = Join-Path $root '_deploy\cloudbase'
$envParams = [ordered]@{
    HOST                 = '0.0.0.0'
    PORT                 = "$Port"
    LIUKANSHAN_DATA_DIR  = '/tmp/liukanshan'
    ZHIHU_DAILY_CAP      = '30'
}
foreach ($key in @('DEEPSEEK_KEY', 'ZHIPU_KEY', 'ZHIHU_SECRET', 'ZHIHU_OAUTH_APPID', 'ZHIHU_OAUTH_APPKEY')) {
    $value = [Environment]::GetEnvironmentVariable($key, 'Process')
    if ($value) { $envParams[$key] = $value }
}
$envJson = ($envParams | ConvertTo-Json -Compress)

Write-Host "== 2/3 部署云托管服务「$ServiceName」（env=$envId）==" -ForegroundColor Cyan
$cliArgs = @(
    'cloudrun', 'deploy',
    '--env-id', $envId,
    '--service-name', $ServiceName,
    '--source', $src,
    '--port', "$Port",
    '--min-num', "$MinNum",
    '--max-num', "$MaxNum",
    '--open-access-types', 'PUBLIC',
    '--env-params', $envJson,
    '--force', '--json'
)
if (-not $NoWait) { $cliArgs += '--wait' }

$output = & $node $tcb @cliArgs 2>&1 | Out-String
Write-Host $output

Write-Host "== 3/3 提取访问地址 ==" -ForegroundColor Cyan
$match = [regex]::Match($output, 'https://[A-Za-z0-9\-\.]+(\.tcloudbase\.com|\.run\.tcloudbase\.com|\.ap-shanghai\.app\.tcloudbase\.com)[^\s"",}]*')
if ($match.Success) {
    Write-Host "服务地址: $($match.Value)" -ForegroundColor Green
    Write-Host "健康检查: $($match.Value)/health" -ForegroundColor Green
} else {
    Write-Host "没从输出里解析到地址，请到控制台「云托管 → 服务 → 概览」查看默认域名。" -ForegroundColor Yellow
}
