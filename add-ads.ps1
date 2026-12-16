# Turns Google AdSense ads on or off in Skyfall Royale. Run it with "Add Ads.bat".
# It only edits index.html, privacy.html and ads.txt, and asks before putting anything online.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding($false)
function Read-Page($n) { [IO.File]::ReadAllText((Join-Path $PSScriptRoot $n), $utf8) }
function Save-Page($n, $t) { [IO.File]::WriteAllText((Join-Path $PSScriptRoot $n), $t, $utf8) }
function Set-Between($text, $before, $after, $value) {
  $i = $text.IndexOf($before); if ($i -lt 0) { throw "Could not find the ad settings. Is this the newest version of the game?" }
  $i += $before.Length; $j = $text.IndexOf($after, $i); return $text.Substring(0, $i) + $value + $text.Substring($j)
}
function Ask($question, $pattern, $hint) {
  while ($true) {
    $a = Read-Host $question; if ($null -eq $a) { exit 1 }
    $a = $a.Trim(); if ($a -match $pattern) { return $a }
    Write-Host "  $hint" -ForegroundColor Yellow
  }
}
$idStart = '<meta name="google-adsense-account" content="'; $slotStart = '<meta name="ad-slots" content="'

Write-Host ""
Write-Host "  SKYFALL ROYALE - ADS" -ForegroundColor Cyan
Write-Host "  1 = Turn ads on, or change them"
Write-Host "  2 = Turn ads off"
Write-Host "  3 = Quit"
$pick = Ask "Pick 1, 2 or 3" '^[123]$' "Type 1, 2 or 3."
if ($pick -eq '3') { exit 0 }

if ($pick -eq '1') {
  Write-Host ""
  Write-Host "An adult (18 or older) needs a Google AdSense account first: https://adsense.google.com"
  Write-Host "This window never needs a password, bank details or a card number. Do not type them here." -ForegroundColor Yellow
  $ok = Ask "Is the AdSense account owned by an adult who said yes to this? (Y/N)" '^[YyNn]$' "Type Y or N."
  if ($ok -match '^[Nn]$') { Write-Host "OK, nothing was changed. Ask a parent or guardian first, then run this again."; exit 0 }

  $raw = Ask "Publisher ID (like pub-1234567890123456)" '^(ca-)?(pub-)?\d{16}$' "It is pub- and then exactly 16 numbers. In AdSense: Account > Settings > Account information."
  $pub = 'pub-' + ($raw -replace '\D', '')
  Write-Host ""
  Write-Host "Ad unit numbers come from AdSense: Ads > By ad unit > Display ads (the data-ad-slot number)."
  Write-Host "Not approved by Google yet? Just press Enter for both. No ads show until you run this again."
  $s1 = Ask "Ad unit for the Play screen" '^(\d{6,14})?$' "Only the number, or press Enter to skip."
  $s2 = Ask "Ad unit for after a match" '^(\d{6,14})?$' "Only the number, or press Enter to skip."
  Write-Host ""
  Write-Host "The privacy page needs an email so parents can reach you. EVERYONE can see it, so use an adult's email" -ForegroundColor Yellow
  Write-Host "made for the game, not a personal one."
  $mail = Ask "Contact email (Enter = leave as it is)" '^([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?$' "That does not look like an email address."

  $page = Read-Page 'index.html'
  $page = Set-Between $page $idStart '"' "ca-$pub"
  $page = Set-Between $page $slotStart '"' "$s1,$s2"
  $priv = Read-Page 'privacy.html'
  if ($mail) { $priv = Set-Between $priv '<!--CONTACT-->' '<!--/CONTACT-->' $mail }
  Save-Page 'index.html' $page
  Save-Page 'privacy.html' $priv
  Save-Page 'ads.txt' "google.com, $pub, DIRECT, f08c47fec0942fa0`n"
  Write-Host ""
  Write-Host "Saved." -ForegroundColor Green
  if (-not ($s1 -or $s2)) { Write-Host "No ads will show yet: Google can check the site now. Run this again once you have the ad unit numbers." }
  if ($priv.Contains('<!--CONTACT-->not set yet')) { Write-Host "The privacy page still has no contact email. Add one before you apply." -ForegroundColor Yellow }
  $msg = 'Set up ads'
} else {
  $page = Read-Page 'index.html'
  $page = Set-Between $page $idStart '"' ''
  $page = Set-Between $page $slotStart '"' ''
  Save-Page 'index.html' $page
  if (Test-Path 'ads.txt') { Remove-Item 'ads.txt' }
  Write-Host "Ads are off." -ForegroundColor Green
  $msg = 'Turn ads off'
}

Write-Host ""
$go = Ask "Put this on the live website now? (Y/N)" '^[YyNn]$' "Type Y or N."
if ($go -match '^[Nn]$') { Write-Host "OK. It is only saved on this computer."; exit 0 }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Host "Git is not installed, so it could not be published." -ForegroundColor Red; exit 1 }
# only the files this tool changes; everything else in the folder stays where it is
$ErrorActionPreference = 'Continue'
$files = @('index.html', 'privacy.html'); if ((Test-Path 'ads.txt') -or (git ls-files ads.txt)) { $files += 'ads.txt' }
git add -- $files
git commit -q -m $msg -- $files
if ($LASTEXITCODE -ne 0) { Write-Host "Nothing new to publish." }
git push origin main
if ($LASTEXITCODE -ne 0) { Write-Host "Publishing failed. Check your internet and that you are signed in to GitHub." -ForegroundColor Red; exit 1 }
Write-Host "Done! The website updates in a few minutes." -ForegroundColor Green
