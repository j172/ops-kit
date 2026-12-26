#requires -Version 7
<#
One Meta setup for every site in a local table file: authorise a site's Facebook Page and Instagram, or its Threads account.
The same questions and screen words (Traditional Chinese) for all sites; one part per run. Secrets are taken from the clipboard (copy the value,
then press Enter), never printed, and the clipboard is cleared after each. Every token is checked with read-only calls BEFORE anything is saved.
It never posts and switches nothing on. Values go to the site's secrets folder on this PC only; an existing file is copied to <file>.bak-<time> first.
The app number is typed by you, compared with the table and checked against the Page token (a Threads token does not say which app made it).
The table is YOURS and stays outside this repository: start from meta-sites.example.json (invented values).
  pwsh -File scripts/meta/meta-setup.ps1 -Sites <table.json> [-Site <name>] [-Only Page|Threads]     (or set META_SITES)
  add -DryRun for fake values, no network, a temp folder
Meta documentation checked 2026-12-27 (Context7): developers.facebook.com/docs/graph-api/reference/v27.0/debug_token ,
/docs/graph-api/reference/user/accounts/ , /documentation/threads/troubleshooting/debug-access-token (no app number in the answer;
graph.threads.com and graph.threads.net are both accepted), /documentation/instagram-platform/reference/instagram-media (instagram_manage_contents)
#>
param([string]$Site = '', [switch]$DryRun, [ValidateSet('', 'Page', 'Threads')][string]$Only = '', [string]$Sites = $env:META_SITES,
  [ValidateSet('', 'app', 'user', 'scope', 'expires', 'long', 'short', 'ig', 'account', 'nouseful', 'never', 'page', 'http400')][string]$Fault = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
if ($Fault -and -not $DryRun) { throw '-Fault is for -DryRun only' }
# Everything that differs per site is in the table file, not in this code.
if (-not $Sites -or -not (Test-Path $Sites)) { throw '找不到設定表：用 -Sites <檔案> 或設定 META_SITES（範例：meta-sites.example.json）。什麼都沒有存。' }
$table = Get-Content -Raw -Encoding utf8 $Sites | ConvertFrom-Json -AsHashtable
$names = ($table.Keys | Sort-Object) -join ', '
if (-not $Site) { $Site = (Read-Host "哪一個網站（$names）").Trim() }
$Site = $Site.ToLowerInvariant()
if (-not $table.ContainsKey($Site)) { throw "網站只能是：$names。什麼都沒有存。" }
if (-not $Only) {
  $part = (Read-Host '哪一段（Page = 臉書粉絲專頁和 Instagram；Threads）').Trim()
  if ($part -notin 'Page', 'Threads') { throw '請輸入 Page 或 Threads。什麼都沒有存。' }
  $Only = $part
}
$s = $table[$Site]
$p = $s.prefix
$dir = if ($DryRun) { Join-Path ([IO.Path]::GetTempPath()) "$Site-meta-dryrun" } else { [Environment]::ExpandEnvironmentVariables(($s.secretsDir -replace '^~', $HOME)) }
# A relative folder would put tokens under wherever this is run from, possibly inside a repository.
if (-not [IO.Path]::IsPathFullyQualified($dir)) { throw '設定表的 secretsDir 要是完整路徑（可以用 ~ 開頭）。什麼都沒有存。' }
# must = refused without; useful = only named; never = only named, with a warning.
$must = @($s.must); $useful = @($s.useful); $threadsMust = @($s.threadsMust); $threadsUseful = @($s.threadsUseful)

function Read-Plain([string]$label, [string]$fake) {
  if ($DryRun) { Write-Host "$label (dry run)"; return $fake }
  return (Read-Host $label).Trim()
}
function Read-Clip([string]$label, [string]$fake) {
  if ($DryRun) { Write-Host "$label (dry run)"; return $fake }
  Read-Host "$label：複製那個值，再按 Enter" | Out-Null
  $v = "$(Get-Clipboard -Raw)".Trim()
  Set-Clipboard -Value ' '
  if (-not $v) { throw "$label：剪貼簿是空的。什麼都沒有存。" }
  return $v
}
# Errors must never show a request URL or Meta's message: either can carry a secret. Only Meta's two numbers are shown.
function Get-StepError([string]$step, $status, [string]$body) {
  $numbers = ''
  try {
    $e = ($body | ConvertFrom-Json).error
    if ("$($e.code)" -match '^\d{1,9}$') { $numbers = "，Meta code $($e.code)" }
    if ("$($e.error_subcode)" -match '^\d{1,9}$') { $numbers += " subcode $($e.error_subcode)" }
  } catch { }
  "步驟 '$step' 失敗（HTTP $status$numbers）。這一段什麼都沒有存；請把步驟名稱和代碼告訴 SA。"
}
function Invoke-Meta([string]$step, [string]$url) {
  if ($DryRun) {
    $extra = if ($Fault -eq 'never') { @('ads_management') } else { @() }
    if ($Fault -eq 'http400' -and $step -eq 'long-lived') { throw (Get-StepError $step 400 '{"error":{"message":"fakesecretwords","code":101,"error_subcode":33}}') }
    switch ($step) {
      'th-exchange' { if ($Fault -in 'long', 'short') { throw "step 'th-exchange' failed (HTTP 400)." }; return [pscustomobject]@{ access_token = ('t' * 40) } }
      'th-debug' {
        $life = if ($Fault -eq 'short') { 3600 } else { 5184000 }
        return [pscustomobject]@{ data = [pscustomobject]@{ is_valid = $true; application = 'Fake app'; expires_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + $life
              scopes = $(if ($Fault -eq 'scope') { @('threads_basic') } elseif ($Fault -eq 'nouseful') { $threadsMust } else { $threadsMust + $threadsUseful + $extra }) } }
      }
      'th-me' { return [pscustomobject]@{ id = '26000000000000001'; username = $(if ($Fault -eq 'account') { 'somebodyelse' } elseif ($s.threads) { $s.threads } else { 'fakeaccount' }) } }
      'long-lived' { return [pscustomobject]@{ access_token = ('u' * 30) } }
      'pages' { return [pscustomobject]@{ data = @([pscustomobject]@{ id = $(if ($s.pageId -and $Fault -ne 'page') { $s.pageId } else { '100000000000001' }); name = 'Fake page'; access_token = ('p' * 30); instagram_business_account = [pscustomobject]@{ id = '17840000000000001' } }) } }
      'ig' { return [pscustomobject]@{ username = $(if ($Fault -eq 'ig') { 'somebodyelse' } elseif ($s.ig) { $s.ig } else { 'fakeig' }) } }
      'debug' {
        return [pscustomobject]@{ data = [pscustomobject]@{
              is_valid = $true
              app_id = $(if ($Fault -eq 'app') { '999999999' } else { $s.app })
              type = $(if ($Fault -eq 'user') { 'USER' } else { 'PAGE' })
              scopes = $(if ($Fault -eq 'scope') { $must[0..($must.Count - 2)] } elseif ($Fault -eq 'nouseful') { $must } else { $must + $useful + $extra })
              expires_at = $(if ($Fault -eq 'expires') { 1803859200 } else { 0 })
              data_access_expires_at = 1805932800
            } }
      }
    }
  }
  try { return Invoke-RestMethod -Uri $url }
  catch {
    throw (Get-StepError $step $_.Exception.Response.StatusCode.value__ "$($_.ErrorDetails.Message)")
  }
}
$enc = { param($v) [uri]::EscapeDataString($v) }
$utcDay = { param($t) [DateTimeOffset]::FromUnixTimeSeconds([long]$t).UtcDateTime.ToString('yyyy-MM-dd') }

# The boxes to tick, one per line, by name (the order Meta's permission pages sort them).
function Show-Boxes([object[]]$required, [object[]]$optional) {
  Write-Host '要勾的權限（先勾好再做權杖）：'
  foreach ($b in (@($required) + @($optional) | Sort-Object)) { Write-Host "  [ ] $b$(if (@($required) -contains $b) { '（一定要）' } else { '（建議）' })" }
}

function Show-Scopes([object[]]$hint, $has, [string]$where) {
  foreach ($w in $hint) {
    if (@($has) -contains $w) { Write-Host "  $w : 有" } else { Write-Host "  $w : 沒有。需要的話，在$where 勾 $w 再做一次權杖（沒有它其他功能照常）。" }
  }
  foreach ($h in @($has)) {
    if (@($s.never | Where-Object { $h -like $_ }).Count) { Write-Host "  注意：這個權杖多勾了 $h，用不到。下次做權杖時取消勾選。" }
  }
}

# Writes the lines into the site's file. A shared file (keepOtherLines) keeps its other lines: only these names change.
function Save-Lines([string]$name, [string[]]$lines) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  $file = Join-Path $dir $name
  $keep = @()
  if (Test-Path $file) {
    Copy-Item $file "$file.bak-$([DateTime]::UtcNow.ToString('yyyyMMddHHmmssfff'))"
    if ($s.keepOtherLines) {
      $written = $lines | ForEach-Object { ($_ -split '=', 2)[0] }
      $keep = @(Get-Content $file | Where-Object { $_ -and ($_ -split '=', 2)[0] -notin $written })
    }
  }
  [IO.File]::WriteAllText($file, (@($keep) + $lines -join "`n") + "`n")
}

function Invoke-ThreadsPart {
  Write-Host "== $Site：Threads =="
  if (-not $s.threads) { throw "設定表沒有 $Site 的 threads（Threads 帳號名稱），沒辦法核對。這一段什麼都沒有存。" }
  Show-Boxes $threadsMust $threadsUseful
  $tSecret = Read-Clip '新 app 的 THREADS App Secret（不是一般的 App Secret）' 'fakethreadssecret'
  # The User Token Generator hands out five fixed rights only (seen 2026-12-27: no threads_delete); the Explorer gives all of them.
  Write-Host 'Threads 權杖的拿法（建議）：Graph API Explorer，網域選 graph.threads.net，選新 app，按 Generate Threads Access Token（短效，工具會自動換成長效，六個權限都拿得到）。'
  Write-Host '備用：app 後台的 User Token Generator（拿不到 threads_delete）。'
  $pasted = Read-Clip "新 app 的 Threads 權杖（$($Site.ToUpperInvariant()) 的帳號）" 'fakethreadstoken'
  # A short token is exchanged for the 60-day one. The dashboard may hand out the long one already, which cannot be exchanged: debug_token decides.
  $token = $pasted
  $exchanged = $false
  $refusal = ''
  try {
    $x = (Invoke-Meta 'th-exchange' "https://graph.threads.com/access_token?grant_type=th_exchange_token&client_secret=$(& $enc $tSecret)&access_token=$(& $enc $pasted)").access_token
    if ($x) { $token = $x; $exchanged = $true }
  } catch { $refusal = $_.Exception.Message }
  if ($DryRun -and -not $exchanged) { $token = 't' * 40 }
  $d = (Invoke-Meta 'th-debug' "https://graph.threads.com/v1.0/debug_token?access_token=$(& $enc $token)&input_token=$(& $enc $token)").data
  $days = [math]::Floor(([long]$d.expires_at - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) / 86400)
  if ($d.is_valid -ne $true) { throw '沒有存：權杖無效' }
  $me = Invoke-Meta 'th-me' "https://graph.threads.com/v1.0/me?fields=id,username&access_token=$(& $enc $token)"
  if (-not $exchanged) { Write-Host "這個權杖的 App：$($d.application)；帳號：@$($me.username)。" }
  $missing = @($threadsMust | Where-Object { @($d.scopes) -notcontains $_ })
  if ($missing.Count) { throw "沒有存：缺少權限 $($missing -join ', ')" }
  if ($days -lt 30) { throw "沒有存：權杖只剩 $days 天，沒有換成長效的。先看上面的 App 和帳號對不對；兩個都對的話，多半是 Threads App Secret 貼錯（要 THREADS 的那一個）。$refusal" }
  if (-not $exchanged) { Write-Host '貼上的已經是長效權杖，不需要再交換。（這次沒辦法順便檢查 App Secret。）' }
  if ("$($me.id)" -notmatch '^\d{5,25}$' -or "$token" -notmatch '^[A-Za-z0-9_-]{20,600}$') { throw '沒有存：有一個值的格式不對' }
  if ($me.username -ne $s.threads) { throw "沒有存：這個 Threads 登入的是 @$($me.username)，不是 @$($s.threads)" }
  Write-Host "App：$($d.application)。Threads 帳號：@$($me.username)。"
  Show-Scopes $threadsUseful $d.scopes 'app 的 Threads 權限'
  if ((Read-Plain "這是 $($Site.ToUpperInvariant()) 的帳號就輸入 y" 'y') -ne 'y') { throw '沒有確認。這一段什麼都沒有存。' }
  $now = [DateTimeOffset]::UtcNow
  $expires = [DateTimeOffset]::FromUnixTimeSeconds([long]$d.expires_at).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
  $lines = @("${p}THREADS_ACCESS_TOKEN=$token", "${p}THREADS_USER_ID=$($me.id)",
    "${p}THREADS_TOKEN_ISSUED_AT=$($now.UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ'))", "${p}THREADS_TOKEN_EXPIRES_AT=$expires")
  if ($s.saveThreadsSecret) { $lines = @("${p}THREADS_APP_SECRET=$tSecret") + $lines }
  Save-Lines $s.threadsFile $lines
  $then = if ($s.nextThreads) { $s.nextThreads } else { $s.next }
  Write-Host "已存到 $($s.threadsFile)（剩 $days 天）。沒有發任何貼文。下一步：$then"
}

function Invoke-PagePart {
  Write-Host "== $Site：臉書粉絲專頁和 Instagram =="
  if (-not $s.ig) { throw "設定表沒有 $Site 的 ig（Instagram 帳號名稱），沒辦法核對。這一段什麼都沒有存。" }
  $appId = Read-Plain '新 app 的 App ID（數字）' $s.app
  if ($appId -notmatch '^\d{5,25}$') { throw 'App ID 只能是數字。這一段什麼都沒有存。' }
  if ($s.app -and $appId -ne $s.app) {
    if ((Read-Plain "這個 App ID 和設定表上 $Site 的不一樣。確定要用你輸入的這個就輸入 y" 'n') -ne 'y') { throw 'App ID 和設定表不一樣。這一段什麼都沒有存。' }
  }
  Show-Boxes $must $useful
  $appSecret = Read-Clip '新 app 的 App Secret' 'fakeappsecret'
  $userToken = Read-Clip "短效使用者權杖（Graph API Explorer：選新 app，勾 $($s.page) 粉絲專頁和它的 Instagram）" 'fakeusertoken'
  $long = (Invoke-Meta 'long-lived' "https://graph.facebook.com/v27.0/oauth/access_token?grant_type=fb_exchange_token&client_id=$(& $enc $appId)&client_secret=$(& $enc $appSecret)&fb_exchange_token=$(& $enc $userToken)").access_token
  if (-not $long) { throw '沒有拿到長效權杖。這一段什麼都沒有存。' }
  # A Page token taken from the page list of a long-lived user token has no expiry date.
  $pages = @((Invoke-Meta 'pages' "https://graph.facebook.com/v27.0/me/accounts?fields=id,name,access_token,instagram_business_account&limit=100&access_token=$(& $enc $long)").data)
  if (-not $pages.Count) { throw "沒有任何粉絲專頁：授權畫面要勾 $($s.page)，再做一次權杖。這一段什麼都沒有存。" }
  for ($i = 0; $i -lt $pages.Count; $i++) { Write-Host "  $($i + 1). $($pages[$i].name)（$($pages[$i].id)）" }
  $answer = Read-Plain "$($s.page) 是第幾號" '1'
  # never echo what was typed: it could be a secret pasted at the wrong prompt
  if ($answer -notmatch '^\d{1,3}$') { throw '那不是號碼。這一段什麼都沒有存。' }
  $pick = [int]$answer
  if ($pick -lt 1 -or $pick -gt $pages.Count) { throw '沒有這個號碼。這一段什麼都沒有存。' }
  $page = $pages[$pick - 1]
  if ($s.pageId -and "$($page.id)" -ne $s.pageId) { throw "沒有存：選到的不是 $($s.page)（粉絲專頁編號和設定表不一樣）" }
  if (-not $s.pageId) { Write-Host "注意：設定表沒有粉絲專頁編號，這次沒有比對。請確認後填進 pageId：$($page.id)" }
  $ig = $page.instagram_business_account.id
  if (-not $ig) { throw '沒有存：這個粉絲專頁沒有連結 Instagram 專業帳號' }
  $igName = (Invoke-Meta 'ig' "https://graph.facebook.com/v27.0/$($ig)?fields=username&access_token=$(& $enc $page.access_token)").username
  if ($igName -ne $s.ig) { throw "沒有存：這個粉絲專頁的 Instagram 是 @$igName，不是 @$($s.ig)" }

  $d = (Invoke-Meta 'debug' "https://graph.facebook.com/v27.0/debug_token?input_token=$(& $enc $page.access_token)&access_token=$(& $enc "$appId|$appSecret")").data
  $missing = @($must | Where-Object { @($d.scopes) -notcontains $_ })
  $wrong = @(
    if ($d.is_valid -ne $true) { '權杖無效' }
    if ("$($d.app_id)" -ne $appId) { '權杖是別的 app 的' }
    if ("$($d.type)" -ne 'PAGE') { '這不是粉絲專頁權杖（Page token）' }
    if ($d.profile_id -and "$($d.profile_id)" -ne "$($page.id)") { '權杖是別的粉絲專頁的' }
    if ([long]$d.expires_at -gt 0) { '權杖有到期日（要沒有到期日的：重新做一個使用者權杖再跑一次）' }
    if ($missing.Count) { "缺少權限 $($missing -join ', ')" }
  )
  if ($wrong.Count) { throw "沒有存：$($wrong -join '；')" }
  if ("$($page.id)" -notmatch '^\d{5,25}$' -or "$ig" -notmatch '^\d{5,25}$' -or "$($page.access_token)" -notmatch '^[A-Za-z0-9_-]{20,}$') { throw '沒有存：有一個值的格式不對' }

  $lines = @("${p}META_PAGE_ID=$($page.id)", "${p}META_PAGE_ACCESS_TOKEN=$($page.access_token)", "${p}IG_USER_ID=$ig")
  if ($s.saveAppAndDataAccess) {
    # The host step checks the app number again and watches the data access date.
    $lines += "${p}META_APP_ID=$appId"
    if ([long]$d.data_access_expires_at -gt 0) { $lines += "${p}META_DATA_ACCESS_EXPIRES_AT=$(& $utcDay $d.data_access_expires_at)" }
  }
  Save-Lines $s.pageFile $lines

  Write-Host "粉絲專頁：$($page.name)。檢查通過：是這個 app、是 Page token、沒有到期日、必要權限齊全。"
  Show-Scopes $useful $d.scopes ' Graph API Explorer '
  Write-Host "已存到 $(Join-Path $dir $s.pageFile)。沒有發任何貼文。下一步：$($s.next)"
}

try { if ($Only -eq 'Page') { Invoke-PagePart } else { Invoke-ThreadsPart } }
catch {
  $other, $file, $name = if ($Only -eq 'Page') { 'Threads', $s.threadsFile, "${p}THREADS_ACCESS_TOKEN" } else { 'Page', $s.pageFile, "${p}META_PAGE_ACCESS_TOKEN" }
  $kept = Join-Path $dir $file
  $also = if ((Test-Path $kept) -and (Select-String -Path $kept -Pattern "^$name=." -Quiet)) { "$other 那一段之前已經存好，沒有動。" } else { '' }
  throw "$($_.Exception.Message)（沒有存的是 $Only 這一段。$also）"
}
Write-Host '最後：按 Win+V，把剪貼簿紀錄裡剛才複製的值清掉。'
