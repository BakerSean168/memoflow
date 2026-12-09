param(
  [ValidateSet('Dev','Build','Daily','Logs','Nightly')][string]$Action='Daily',
  [string]$DailyRoot,
  [switch]$Publish
)
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if(!$DailyRoot){$DailyRoot=Join-Path (Split-Path $repo) 'memoflow-developer'}
$DailyRoot=[IO.Path]::GetFullPath($DailyRoot)
Set-Location $repo
$env:NX_DAEMON='false';$env:NX_NO_CLOUD='true';$env:NX_TUI='false'
function Run-Native([string]$File,[string[]]$Arguments){
 & $File @Arguments
 if($LASTEXITCODE -ne 0){throw "$File failed ($LASTEXITCODE)"}
}
$pointer=Join-Path $DailyRoot 'current.json'
if($Action -eq 'Dev'){
 $env:MEMOFLOW_DESKTOP_STORAGE_ROOT=Join-Path $repo '.desktop-dev'
 Remove-Item Env:MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT -ErrorAction SilentlyContinue
 Run-Native 'pnpm' @('nx','run','desktop:serve-safe','--parallel=2')
}elseif($Action -eq 'Build'){
 $sourceDev=Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq 'node.exe' -and $_.CommandLine -like "*$repo*" -and
  $_.CommandLine -match '[\\/]vite[\\/]bin[\\/]vite\.js' -and $_.CommandLine -notmatch '\sbuild(\s|$)'
 }
 if($sourceDev){throw 'Close Windows Dev before Build: they share compiler output directories. The daily app may remain open.'}

 Run-Native 'pnpm' @('nx','run','desktop:package-developer','--parallel=2')
 $source=Join-Path $repo 'apps\desktop\dist-developer\win-unpacked'
 if(!(Test-Path (Join-Path $source 'memoflow-developer.exe'))){throw 'Developer executable missing'}
 $version=Join-Path $DailyRoot ('versions\'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
 New-Item -ItemType Directory -Force $version | Out-Null
 & robocopy $source $version /E /R:1 /W:1 /NFL /NDL /NJH /NJS
 if($LASTEXITCODE -gt 7){throw 'Copy failed; current daily build was preserved'}
 $metadata=Get-Content (Join-Path $version 'developer-build.json') -Raw | ConvertFrom-Json
 $next=Join-Path $DailyRoot 'current.next.json'
 @{directory=$version;commit=$metadata.commit;dirty=$metadata.dirty;builtAt=$metadata.builtAt} | ConvertTo-Json | Set-Content -Encoding UTF8 $next
 Move-Item -Force $next $pointer
 Write-Host "Daily build ready: $version; restart Daily to use it. Profile was preserved."
}elseif($Action -eq 'Daily'){
 if(!(Test-Path $pointer)){throw 'Run Build first'}
 $current=Get-Content $pointer -Raw | ConvertFrom-Json
 $exe=Join-Path $current.directory 'memoflow-developer.exe'
 if(Get-Process -Name 'memoflow-developer' -ErrorAction SilentlyContinue){throw 'Close MemoFlow Developer before starting another build'}
 $env:MEMOFLOW_DESKTOP_STORAGE_ROOT=Join-Path $DailyRoot 'profile'
 Remove-Item Env:MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT -ErrorAction SilentlyContinue
 Remove-Item Env:VITE_DEV_SERVER_URL -ErrorAction SilentlyContinue
 $env:MEMOFLOW_API_URL='https://memoflow.bakersean.top/api/v1'
 $env:PORTABLE_EXECUTABLE_FILE=$exe
 $env:PORTABLE_EXECUTABLE_DIR=$current.directory
 Start-Process -FilePath $exe -WorkingDirectory $current.directory
}elseif($Action -eq 'Logs'){
 $logs=Join-Path $DailyRoot 'profile\state\logs'
 New-Item -ItemType Directory -Force $logs | Out-Null
 Start-Process explorer.exe -ArgumentList $logs
}elseif($Action -eq 'Nightly'){
 $current=Get-Content $pointer -Raw | ConvertFrom-Json
 if($current.dirty){throw 'Build contains uncommitted edits. Merge, rebuild and validate the clean main commit first.'}
 Run-Native 'git' @('fetch','origin','main')
 $head=(& git rev-parse HEAD).Trim();$remote=(& git rev-parse origin/main).Trim()
 if($LASTEXITCODE -ne 0 -or $head -ne $remote -or $head -ne $current.commit){throw 'Daily build must match current origin/main exactly'}
 if((& git branch --show-current).Trim() -ne 'main' -or (& git status --porcelain)){throw 'Nightly requires a clean main checkout'}
 $dry='true';if($Publish){$dry='false'}
 Run-Native 'gh' @('workflow','run','nightly-release.yml','--ref','main','-f',"dry_run=$dry",'-f','allow_early=false','-f',"expected_sha=$head")
}
