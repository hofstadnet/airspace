<#
  Legger nøklene til NOTAM-kilden inn som hemmeligheter i miljøet production, og starter publiseringen. Kjøres på
  PC-en i vanlig Windows PowerShell (5.1) eller PowerShell 7, i mappen til repoet:

    powershell -ExecutionPolicy Bypass -File scripts\notam-keys.ps1 -Env test
    powershell -ExecutionPolicy Bypass -File scripts\notam-keys.ps1 -Env prod

  Skriptet spør om nøkkelen (KEY) og hemmeligheten (SECRET) fra regnearket du fikk. Det du skriver, vises ikke og
  lagres ikke på PC-en. De lagres som én hemmelighet, NOTAM_KEY_TEST eller NOTAM_KEY_PROD, på formen KEY:SECRET.
  Hvilket miljø tjenesten bruker, står i oppsettet i D1 (app_kv «notam», se docs/oppsett.md), så test og produksjon
  byttes uten kodeendring.
#>
param(
  [ValidateSet('test', 'prod')][string]$Env = 'test',
  [string]$Repo = ''
)
$ErrorActionPreference = 'Continue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = $utf8
[Console]::OutputEncoding = $utf8

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'Fant ikke gh. Installer GitHub CLI: winget install GitHub.cli' }
gh auth status *> $null
if ($LASTEXITCODE -ne 0) { throw 'Ikke logget inn i gh. Kjør: gh auth login' }
if (-not $Repo) { $Repo = gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>$null }
if (-not $Repo) { throw 'Fant ikke repoet. Kjør skriptet i mappen til repoet, eller gi -Repo eier/navn.' }
Write-Host "Repo: $Repo, miljø for NOTAM: $Env"

function Read-Secret([string]$Prompt) {
  $s = Read-Host -AsSecureString $Prompt
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

$id = (Read-Secret 'KEY fra regnearket').Trim()
$secret = (Read-Secret 'SECRET fra regnearket').Trim()
if (-not $id -or -not $secret) { throw 'KEY og SECRET kan ikke være tomme.' }
if ($id.Contains(':')) { throw 'KEY har et kolon. Sjekk at du kopierte KEY og ikke noe annet.' }
if ($id -eq $secret) { throw 'KEY og SECRET er like. Sjekk at du kopierte begge.' }
Write-Host "  KEY har $($id.Length) tegn, SECRET har $($secret.Length) tegn."

$name = if ($Env -eq 'prod') { 'NOTAM_KEY_PROD' } else { 'NOTAM_KEY_TEST' }
# --body, ikke røret: et rør kan legge til BOM eller linjeskift, og da blir hemmeligheten feil uten feilmelding
gh secret set $name --repo $Repo --env production --body "$($id):$($secret)" 2>&1 | Out-Null
$ok = $LASTEXITCODE -eq 0
$id = $null; $secret = $null
if (-not $ok) { throw "Fikk ikke lagret $name i production." }
Write-Host "  $name lagret i production."

gh workflow run ci.yml --repo $Repo --ref main
if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke startet publiseringen. Start den i Actions → Build → Run workflow.' }
Write-Host "Publiseringen er startet. Følg med på https://github.com/$Repo/actions"
