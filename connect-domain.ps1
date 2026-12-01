# Connects your own domain (for example one bought on Squarespace) to a website on GitHub Pages.
# Run it with "Connect Domain.bat" (for the game), or "Publish Games Page.bat" uses it for the games page.
# Safe to run again: it remembers your answers and skips finished steps.
#   GitHub side : writes a CNAME file and publishes it, so GitHub answers on your address
#   Squarespace : shows the exact DNS records to add (Squarespace has no way for programs to add them), then waits for them
#   Checks      : the site loads on your address, and helps you switch on HTTPS (the padlock)
param(
  [string]$Site = '',            # folder of the website to connect (default: this script's folder)
  [string]$Expect = 'Skyfall',   # text that proves the right site is loading
  [string]$DefaultSub = 'play',  # suggested word in front of the domain
  [string]$What = 'game'         # what we're connecting, for the messages
)
$ErrorActionPreference = 'Continue'
if (-not $Site) { $Site = $PSScriptRoot }
Set-Location $Site
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Step($n, $t) { Write-Host ""; Write-Host "[$n/6] $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host "      $t" -ForegroundColor Green }
function Info($t) { Write-Host "      $t" }
function Warn($t) { Write-Host "      $t" -ForegroundColor Yellow }
function Quit($t) { Write-Host ""; Write-Host $t -ForegroundColor Red; Read-Host "Press Enter to close" | Out-Null; exit 1 }
function Wait-User($t) { Write-Host ""; Read-Host "      $t  (press Enter when done)" | Out-Null }
function Ask($q, $default) {
  $prompt = "      $q"; if ($default) { $prompt += " [Enter = $default]" }
  $a = Read-Host $prompt; if (-not $a) { $a = $default }; return ("" + $a).Trim()
}
function Clean-Domain($d) { return (("" + $d).Trim().ToLower() -replace '^[a-z]+://', '' -replace '/.*$', '' -replace '\.$', '' -replace '^www\.', '') }

# GitHub Pages' published addresses for a whole (apex) domain
$GITHUB_IPS = @('185.199.108.153', '185.199.109.153', '185.199.110.153', '185.199.111.153')
$SAVE = Join-Path $Site 'custom-domain.json'

# DNS lookups go to public DNS servers, so a stale answer cached on this PC doesn't fool the check
function Get-Cname($name) {
  foreach ($srv in '8.8.8.8', '1.1.1.1') {
    try { $r = Resolve-DnsName -Name $name -Type CNAME -Server $srv -DnsOnly -QuickTimeout -ErrorAction Stop | Where-Object { $_.Type -eq 'CNAME' } | Select-Object -First 1
      if ($r) { return $r.NameHost.TrimEnd('.').ToLower() } } catch {}
  }
  return $null
}
function Get-ARecords($name) {
  foreach ($srv in '8.8.8.8', '1.1.1.1') {
    try { $r = @(Resolve-DnsName -Name $name -Type A -Server $srv -DnsOnly -QuickTimeout -ErrorAction Stop | Where-Object { $_.Type -eq 'A' } | ForEach-Object { $_.IPAddress })
      if ($r.Count) { return $r } } catch {}
  }
  return @()
}
function Test-Url($u) { try { $r = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 15; return ($r.StatusCode -eq 200 -and $r.Content -match $Expect) } catch { return $false } }

Write-Host ""
Write-Host "  CONNECT YOUR DOMAIN - $($What.ToUpper())" -ForegroundColor Yellow
Write-Host "  Puts your $What on your own web address (for example $DefaultSub.yourname.com)."

# ---------------------------------------------------------------- 1. the GitHub website
Step 1 "Finding your $What on GitHub"
if (-not (Test-Path 'publish-target.txt')) { Quit "Your $What isn't on GitHub yet. Publish it first, then run this again." }
$repo = (Get-Content 'publish-target.txt' -Raw).Trim()
$owner = $repo.Split('/')[0].ToLower(); $repoName = $repo.Split('/')[1]
$pagesHost = "$owner.github.io"
$pagesUrl = if ($repoName.ToLower() -eq $pagesHost) { "https://$pagesHost/" } else { "https://$pagesHost/$repoName/" }
Ok "Right now it's at: $pagesUrl"

# ---------------------------------------------------------------- 2. which address
Step 2 "Choosing the address"
$saved = $null; if (Test-Path $SAVE) { try { $saved = Get-Content $SAVE -Raw | ConvertFrom-Json } catch {} }
$domain = Clean-Domain (Ask "Your domain from Squarespace (like mygame.com)" $(if ($saved) { $saved.domain } else { '' }))
if ($domain -notmatch '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$') { Quit "'$domain' doesn't look like a domain name. Type just the name, like mygame.com" }
Write-Host ""
Info "How should people reach your $What?"
Info "  1) $DefaultSub.$domain    (recommended - anything else on your domain, like a Squarespace website, keeps working)"
Info "  2) www.$domain and $domain    (the whole domain goes here - this replaces a Squarespace website on it)"
$mode = Ask "Type 1 or 2" $(if ($saved) { "" + $saved.mode } else { '1' })
if ($mode -ne '1' -and $mode -ne '2') { Quit "Please run it again and type 1 or 2." }
$sub = ''
if ($mode -eq '1') {
  $sub = (Ask "Word in front of your domain (like $DefaultSub)" $(if ($saved -and $saved.sub) { $saved.sub } else { $DefaultSub })).ToLower()
  if ($sub -notmatch '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$') { Quit "Use only letters, numbers and dashes for that part." }
  $siteHost = "$sub.$domain"
} else {
  # whole domain: the site lives on www.<domain> (needs one easy record) and the bare <domain> forwards to it
  # once its records point at GitHub - so the site works even before the bare domain is switched over
  $siteHost = "www.$domain"
}
@{ domain = $domain; mode = $mode; sub = $sub } | ConvertTo-Json | Set-Content -Encoding ascii $SAVE
Ok "Address: $siteHost"

# the address GitHub serves must point at GitHub (a CNAME record)
function Test-Dns { return ((Get-Cname $siteHost) -eq $pagesHost) }
# for the whole-domain choice, the bare domain also needs GitHub's four A records to forward to www
function Test-Apex { $ips = @(Get-ARecords $domain); return ($ips.Count -gt 0 -and @($ips | Where-Object { $GITHUB_IPS -notcontains $_ }).Count -eq 0) }

# ---------------------------------------------------------------- 3. GitHub side
Step 3 "Telling GitHub to answer on $siteHost"
# GitHub Pages reads the address from a file called CNAME in the website
[IO.File]::WriteAllText((Join-Path $Site 'CNAME'), "$siteHost`n")
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Site 'publish.ps1')
if ($LASTEXITCODE -ne 0) { Quit "Publishing to GitHub failed (see above). Run this again." }
Ok "GitHub knows about $siteHost."

# ---------------------------------------------------------------- 4. Squarespace DNS
Step 4 "Pointing $siteHost at GitHub (in Squarespace)"
if (Test-Dns) { Ok "Already done - $siteHost points at GitHub." }
else {
  $hostPart = if ($mode -eq '1') { $sub } else { 'www' }
  Info "Squarespace doesn't let programs change DNS, so add this record yourself (about 1 minute):"
  Info "  1. In the Squarespace page that just opened: click $domain > DNS > DNS Settings"
  Info "  2. Under 'Custom records' click 'Add record' and fill in:"
  Write-Host "           Host: $hostPart      Type: CNAME      Data: $pagesHost" -ForegroundColor White
  Info "     (if a '$hostPart' record already exists, e.g. in Squarespace Defaults, delete that one first)"
  Info "  3. Click Save."
  Set-Clipboard -Value $pagesHost
  Info "  ($pagesHost is copied - paste it into Data with Ctrl+V)"
  Start-Process "https://account.squarespace.com/domains"
  Wait-User "Add the record in Squarespace"
  Info "Waiting for the internet to see the new record (usually a few minutes)..."
  $deadline = (Get-Date).AddMinutes(15)
  while (-not (Test-Dns) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 15; Write-Host "." -NoNewline }
  Write-Host ""
  if (-not (Test-Dns)) {
    $c = Get-Cname $siteHost; if ($c) { Warn "$siteHost points at '$c' instead of '$pagesHost' - check the Data box." }
    # don't leave the site pointing at an address that doesn't work yet (that would break its github.io links too)
    Warn "Undoing the address change for now, so all your existing links keep working..."
    Remove-Item (Join-Path $Site 'CNAME') -ErrorAction SilentlyContinue
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Site 'publish.ps1') | Out-Host
    Quit "The new record isn't visible yet - that can take up to a few hours. Run this again after it's added; it will connect the address then."
  }
  Ok "$siteHost now points at GitHub."
}
if ($mode -eq '2') {
  # optional extra: make the bare domain (no www) forward to the site too
  if (Test-Apex) { Ok "$domain (without www) points at GitHub too - it will forward to $siteHost." }
  else {
    Warn "Your site works at $siteHost. To make plain $domain (no www) work too, in the same DNS Settings page:"
    Info "  - delete the four 'Squarespace Defaults' A records (Host @) - this disconnects a Squarespace website on $domain"
    Info "  - add four records:   Host: @   Type: A   Data: each of $($GITHUB_IPS -join ', ')"
    Set-Clipboard -Value ($GITHUB_IPS -join "`r`n")
    Info "  (the four numbers are copied) - this is optional; you can do it any time."
  }
}

# ---------------------------------------------------------------- 5. logins on the new address
Step 5 "Allowing logins on the new address (Firebase)"
$cfg = if (Test-Path 'firebase-config.js') { Get-Content 'firebase-config.js' -Raw } else { '' }
$projectId = [regex]::Match($cfg, 'projectId\s*:\s*["'']([^"'']+)["'']').Groups[1].Value
if ($projectId) {
  Info "In the Firebase page that just opened: Authorized domains > Add domain > type $siteHost > Add."
  Set-Clipboard -Value $siteHost
  Info "($siteHost is copied - paste it with Ctrl+V)"
  Start-Process "https://console.firebase.google.com/project/$projectId/authentication/settings"
  Wait-User "Add $siteHost as an authorized domain"
} else { Ok "No logins on this $What - nothing to do here." }

# ---------------------------------------------------------------- 6. check the website + HTTPS
Step 6 "Checking your $What loads on $siteHost"
$deadline = (Get-Date).AddMinutes(8)
while (-not (Test-Url "http://$siteHost/") -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 15; Write-Host "." -NoNewline }
Write-Host ""
if (Test-Url "http://$siteHost/") { Ok "Your $What loads at $siteHost" }
else { Warn "GitHub hasn't switched over yet - it can take a little while after the DNS change. Try the address again in a few minutes." }
if (Test-Url "https://$siteHost/") {
  Ok "The secure https:// address works too."
  Info "Last step: on the GitHub page that just opened, tick 'Enforce HTTPS' so everyone gets the padlock."
} else {
  Warn "GitHub is still making the security certificate (the padlock). That usually takes 15-60 minutes."
  Info "When it's ready, tick 'Enforce HTTPS' on the GitHub page that just opened (Settings > Pages)."
}
Start-Process "https://github.com/$repo/settings/pages"

Write-Host ""
Write-Host "  ALL SET! Your $What's address: http://$siteHost/" -ForegroundColor Green
Write-Host "  (it becomes https:// once GitHub finishes the padlock). The old github.io link forwards there automatically."
Start-Process "http://$siteHost/"
Read-Host "Press Enter to close" | Out-Null
