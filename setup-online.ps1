# Sets up free, always-on online play for Skyfall Royale. Run it with "Set Up Online.bat".
#   Firebase  -> accounts, matchmaking and match traffic (database + rules + sign-in)
#   GitHub    -> the game website (GitHub Pages)
# Safe to run again: every step checks what is already done and skips it.
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Step($n, $t) { Write-Host ""; Write-Host "[$n/6] $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host "      $t" -ForegroundColor Green }
function Info($t) { Write-Host "      $t" }
function Warn($t) { Write-Host "      $t" -ForegroundColor Yellow }
function Quit($t) { Write-Host ""; Write-Host $t -ForegroundColor Red; Read-Host "Press Enter to close"; exit 1 }
function Wait-User($t) { Write-Host ""; Read-Host "      $t  (press Enter when done)" | Out-Null }

# run the Firebase command-line tool (downloaded automatically by npx the first time)
function Firebase { & npx.cmd --yes firebase-tools@latest @args }
function Firebase-Json {
  $out = (& npx.cmd --yes firebase-tools@latest @args --json 2>$null) | Out-String
  $i = $out.IndexOf('{'); if ($i -lt 0) { return $null }
  try { return $out.Substring($i) | ConvertFrom-Json } catch { return $null }
}

Write-Host ""
Write-Host "  SKYFALL ROYALE - ONLINE SETUP" -ForegroundColor Yellow
Write-Host "  This connects the game to your free Firebase project and puts it on GitHub Pages."

# ---------------------------------------------------------------- 1. settings
Step 1 "Reading your Firebase settings from firebase-config.js"
$cfgText = if (Test-Path 'firebase-config.js') { Get-Content 'firebase-config.js' -Raw } else { '' }
function Get-Field($name) { $m = [regex]::Match($cfgText, "$name\s*:\s*[""']([^""']+)[""']"); if ($m.Success) { $m.Groups[1].Value } else { $null } }
$cfg = [ordered]@{}
foreach ($k in 'apiKey', 'authDomain', 'databaseURL', 'projectId', 'storageBucket', 'messagingSenderId', 'appId') { $v = Get-Field $k; if ($v) { $cfg[$k] = $v } }
if (-not $cfg.apiKey -or -not $cfg.projectId) {
  Warn "No Firebase settings found yet."
  Info "1) At console.firebase.google.com create a project (Analytics off)."
  Info "2) Project settings > Your apps > </> (Web) > Register app."
  Info "3) Copy the 'const firebaseConfig = { ... };' block into firebase-config.js and save."
  Start-Process "https://console.firebase.google.com/"
  Quit "Then run Set Up Online.bat again."
}
$project = $cfg.projectId
Ok "Project: $project"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Start-Process "https://nodejs.org"; Quit "Node.js is needed for setup. Install the LTS version from nodejs.org, then run this again." }

# ---------------------------------------------------------------- 2. Firebase login
Step 2 "Signing in to Firebase (a browser window may open - use the Google account that owns the project)"
Firebase login
$check = Firebase-Json projects:list
if (-not $check -or $check.status -ne 'success') { Quit "Could not sign in to Firebase. Run this again and finish the sign-in in the browser." }
if (-not ($check.result | Where-Object { $_.projectId -eq $project })) { Quit "Your Google account can't see the project '$project'. Sign in with the account that made it:  npx firebase-tools login --reauth" }
Ok "Signed in."

# ---------------------------------------------------------------- 3. database
Step 3 "Creating the Realtime Database (stores accounts' stats, lobbies and matches)"
function Get-DbUrl {
  $r = Firebase-Json database:instances:list --project $project
  if (-not $r -or $r.status -ne 'success' -or -not $r.result) { return $null }
  $inst = @($r.result) | Sort-Object { if ($_.type -eq 'DEFAULT_DATABASE') { 0 } else { 1 } } | Select-Object -First 1
  if ($inst.databaseUrl) { return $inst.databaseUrl }
  if ($inst.name) { return "https://" + ($inst.name -split '/')[-1] + ".firebaseio.com" }
  return $null
}
$dbUrl = Get-DbUrl
if (-not $dbUrl) {
  Info "Creating it in the US (free plan)..."
  Firebase database:instances:create "$project-default-rtdb" --location us-central1 --project $project | Out-Host
  $dbUrl = Get-DbUrl
}
$tries = 0
while (-not $dbUrl -and $tries -lt 3) {
  $tries++
  Warn "Firebase wants you to create the database once by hand:"
  Info "Click 'Create database' > pick a location > 'Start in locked mode' > Enable."
  Start-Process "https://console.firebase.google.com/project/$project/database"
  Wait-User "Create the database in the page that just opened"
  $dbUrl = Get-DbUrl
}
if (-not $dbUrl) { Quit "Still no database found. Create it in the Firebase console, then run this again." }
Ok "Database: $dbUrl"

# ---------------------------------------------------------------- 4. rules + config file
Step 4 "Uploading the database security rules and saving the game's settings"
'{ "database": { "rules": "database.rules.json" } }' | Set-Content -Encoding ascii 'firebase.json'
"{ ""projects"": { ""default"": ""$project"" } }" | Set-Content -Encoding ascii '.firebaserc'
Firebase deploy --only database --project $project --non-interactive | Out-Host
if ($LASTEXITCODE -ne 0) { Quit "Uploading the rules failed (see the message above). Run this again." }
Ok "Rules uploaded."
$cfg.databaseURL = $dbUrl
$lines = ($cfg.Keys | ForEach-Object { "  $($_): ""$($cfg[$_])""" }) -join ",`r`n"
$js = "// Firebase settings for online play (written by Set Up Online.bat).`r`n// These values are not secret - the database rules protect your data.`r`nwindow.FIREBASE_CONFIG = {`r`n$lines`r`n};`r`n"
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'firebase-config.js'), $js, (New-Object Text.UTF8Encoding($false)))
Ok "firebase-config.js updated."

# ---------------------------------------------------------------- 5. sign-in
Step 5 "Checking that username/password sign-in is turned on"
function Test-SignIn {
  $email = "setup-check-" + [guid]::NewGuid().ToString('N').Substring(0, 10) + "@players.skyfall-royale.game"
  $body = @{ email = $email; password = [guid]::NewGuid().ToString('N'); returnSecureToken = $true } | ConvertTo-Json
  try {
    $r = Invoke-RestMethod -Method Post -Uri "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=$($cfg.apiKey)" -Body $body -ContentType 'application/json'
    # remove the throwaway test account again
    try { Invoke-RestMethod -Method Post -Uri "https://identitytoolkit.googleapis.com/v1/accounts:delete?key=$($cfg.apiKey)" -Body (@{ idToken = $r.idToken } | ConvertTo-Json) -ContentType 'application/json' | Out-Null } catch {}
    return 'ok'
  } catch {
    # Windows PowerShell hides Firebase's reason (e.g. CONFIGURATION_NOT_FOUND) inside the response body - read it
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { return $_.ErrorDetails.Message }
    try { $sr = New-Object IO.StreamReader($_.Exception.Response.GetResponseStream()); $txt = $sr.ReadToEnd(); if ($txt) { return $txt } } catch {}
    return $_.Exception.Message
  }
}
$res = Test-SignIn; $tries = 0
while ($res -ne 'ok' -and $tries -lt 4) {
  $tries++
  if ($res -match 'OPERATION_NOT_ALLOWED|CONFIGURATION_NOT_FOUND|ADMIN_ONLY_OPERATION') {
    Warn "Sign-in needs one switch flipped in Firebase:"
    Info "If you see 'Get started', click it. Then click 'Email/Password',"
    Info "turn on the FIRST toggle (Email/Password), and click Save."
    Start-Process "https://console.firebase.google.com/project/$project/authentication/providers"
    Wait-User "Turn on Email/Password in the page that just opened"
  } else {
    Warn "Firebase said: $res"
    Wait-User "Check your internet connection / API key, then try again"
  }
  $res = Test-SignIn
}
if ($res -ne 'ok') { Quit "Sign-in still isn't working. Run this again after turning on Email/Password." }
Ok "Accounts work."

# ---------------------------------------------------------------- 6. GitHub Pages
Step 6 "Putting the game website on GitHub Pages"
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Start-Process "https://git-scm.com/download/win"; Quit "Git is needed. Install it, then run this again." }
if (-not (Test-Path 'publish-target.txt')) {
  Info "Make an EMPTY public repository (the page is filled in for you - just click 'Create repository')."
  Start-Process "https://github.com/new?name=skyfall-royale&visibility=public&description=Skyfall%20Royale%20-%20free%20online%20battle%20royale"
  Wait-User "Create the repository, then copy its address from the browser"
}
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'publish.ps1')
if ($LASTEXITCODE -ne 0) { Quit "Publishing to GitHub failed (see above). Run this again." }
$repo = (Get-Content 'publish-target.txt' -Raw).Trim()
$owner = $repo.Split('/')[0].ToLower(); $name = $repo.Split('/')[1]
$site = "https://$owner.github.io/$name/"
# once a custom domain is connected (Connect Domain.bat), GitHub serves the game there instead
if (Test-Path 'CNAME') { $site = "http://$((Get-Content 'CNAME' -Raw).Trim())/" }

function Test-Site { try { $r = Invoke-WebRequest -Uri $site -UseBasicParsing -TimeoutSec 15; return $r.StatusCode -eq 200 -and $r.Content -match 'Skyfall' } catch { return $false } }
if (-not (Test-Site)) {
  Warn "Turn on GitHub Pages once:"
  Info "Under 'Build and deployment' choose 'Deploy from a branch', branch 'main', folder '/ (root)', Save."
  Start-Process "https://github.com/$repo/settings/pages"
  Wait-User "Turn on Pages in the page that just opened"
  Info "Waiting for the website to go live (usually 1-2 minutes)..."
  $deadline = (Get-Date).AddMinutes(6)
  while (-not (Test-Site) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 10; Write-Host "." -NoNewline }
  Write-Host ""
}
if (Test-Site) { Ok "Website is live." } else { Warn "The website isn't up yet - GitHub can take a few more minutes. Try the link below shortly." }

Write-Host ""
Write-Host "  ALL SET! Online play is free and always on." -ForegroundColor Green
Write-Host "  Game link (send it to friends):  $site" -ForegroundColor Green
Write-Host "  After changing the game, run 'Publish to GitHub.bat' to update the website."
Start-Process $site
Read-Host "Press Enter to close"
