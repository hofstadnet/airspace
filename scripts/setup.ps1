<#
  Oppsett av GitHub for luftromstjenesten (hofstadnet/airspace). Kjøres én gang på PC-en i vanlig Windows PowerShell
  (5.1) eller PowerShell 7, i mappen til repoet. Kan kjøres på nytt: det som alt finnes, hoppes over.

    gh auth login        # første gang, logg inn som eieren av repoet
    powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -TermsFile <sti til ordlista>

  Det skriptet gjør:
    1. Lager miljøet production, som bare main kan bruke.
    2. Kopierer repovariabelen CLOUDFLARE_ACCOUNT_ID fra hofstadnet/wx.
    3. Lager ikke tokenet airspace-deploy: fornyeren (hofstadnet/token-rotator) lager det fra tokens.json der, som er
       den eneste lista over rettighetene. Mangler det, sier skriptet hvordan det lages for hånd.
    4. Spør om nøkkelen til kilden (SOURCE_KEY). Det du skriver, vises ikke og lagres ikke på PC-en.
    5. Legger ordlista over kildenavn i repohemmeligheten SOURCE_TERMS når -TermsFile er gitt.
    6. Tilbyr å starte publiseringen.
  Ingen verdier står i repoet. Med -Replace spør skriptet om nøkkelen på nytt.
#>
param(
  [string]$Repo = '',
  [string]$SharedFrom = 'hofstadnet/wx',
  [string]$TermsFile = '',
  [switch]$Replace
)
# Continue, ikke Stop: i Windows PowerShell 5.1 blir feilmeldinger fra gh på stderr ellers en stoppende feil før
# skriptet rekker å lese svaret. Hvert kall sjekker $LASTEXITCODE, og throw stopper alltid.
$ErrorActionPreference = 'Continue'
$utf8 = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = $utf8
[Console]::OutputEncoding = $utf8

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'Fant ikke gh. Installer GitHub CLI: winget install GitHub.cli' }
gh auth status *> $null
if ($LASTEXITCODE -ne 0) { throw 'Ikke logget inn i gh. Kjør: gh auth login' }

if (-not $Repo) { $Repo = gh repo view --json nameWithOwner --jq '.nameWithOwner' 2>$null }
if (-not $Repo) { throw 'Fant ikke repoet. Kjør skriptet i mappen til repoet, eller gi -Repo eier/navn.' }
Write-Host "Repo: $Repo"

function Read-Secret([string]$Prompt) {
  $s = Read-Host -AsSecureString $Prompt
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function Set-EnvSecret([string]$Name, [string]$Value) {
  # --body, ikke røret: et rør kan legge til BOM eller linjeskift, og da blir hemmeligheten feil uten feilmelding
  gh secret set $Name --repo $Repo --env production --body $Value 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Fikk ikke lagret $Name i production." }
  Write-Host "  $Name lagret i production."
}

# 1. Miljøet production, bare main
$tmp = [IO.Path]::GetTempFileName()
try {
  [IO.File]::WriteAllText($tmp, '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}', $utf8)
  gh api -X PUT "repos/$Repo/environments/production" --input $tmp 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke laget miljøet production. Er repoet offentlig? Private repoer har ikke miljøer på GitHub Free.' }
} finally { Remove-Item -Force $tmp -ErrorAction SilentlyContinue }
gh api -X POST "repos/$Repo/environments/production/deployment-branch-policies" -f name=main -f type=branch 2>&1 | Out-Null
Write-Host 'Miljøet production er klart (bare main).'

# 2. Kontoen, som i wx
$account = gh variable get CLOUDFLARE_ACCOUNT_ID --repo $Repo 2>$null
if ($LASTEXITCODE -ne 0 -or -not "$account".Trim()) {
  $account = gh variable get CLOUDFLARE_ACCOUNT_ID --repo $SharedFrom 2>$null
  if ($LASTEXITCODE -ne 0 -or -not "$account".Trim()) { $account = Read-Host 'CLOUDFLARE_ACCOUNT_ID (32 tegn, står i adressen i dashbordet)' }
  $account = "$account".Trim()
  gh variable set CLOUDFLARE_ACCOUNT_ID --repo $Repo --body $account | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke satt CLOUDFLARE_ACCOUNT_ID.' }
  Write-Host 'CLOUDFLARE_ACCOUNT_ID er satt.'
}
$account = "$account".Trim()

$have = @(gh secret list --repo $Repo --env production --json name --jq '.[].name' 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke lest hemmelighetene i production.' }

# 3. Tokenet for publiseringen lages ikke her. Fornyeren (hofstadnet/token-rotator) lager og fornyer det fra tokens.json
#    der, som er den eneste lista over rettighetene. Mangler det, lager fornyeren det neste natt, eller det lages nå
#    for hånd fra samme liste med scripts/tokens.mjs der.
if ($have -notcontains 'CLOUDFLARE_DEPLOY_TOKEN') {
  Write-Host ''
  Write-Host 'CLOUDFLARE_DEPLOY_TOKEN mangler. Fornyeren lager det neste natt. Vil du ha det nå, lag et oppstartstoken i'
  Write-Host 'Cloudflare (Account API Tokens Edit og Zone Read, utløp 1 dag) og kjør:'
  Write-Host "  cd D:\git\hofstadnet\token-rotator; git pull; npm.cmd ci; node scripts\tokens.mjs --repo airspace --account $account"
} else { Write-Host 'CLOUDFLARE_DEPLOY_TOKEN finnes (fornyes av fornyeren).' }

# 4. Nøkkelen til kilden
if ($Replace -or $have -notcontains 'SOURCE_KEY') {
  Write-Host ''
  $key = Read-Secret 'Nøkkelen til kilden (API-nøkkelen fra API Clients i profilen din der)'
  if (-not $key) { throw 'Nøkkelen kan ikke være tom.' }
  Set-EnvSecret 'SOURCE_KEY' $key.Trim()
  $key = $null
} else { Write-Host 'SOURCE_KEY finnes, hopper over.' }

# 5. Ordlista over kildenavn (repohemmelighet, uten tilgang til noe)
if ($TermsFile) {
  if (-not (Test-Path $TermsFile)) { throw "Fant ikke $TermsFile." }
  $terms = [IO.File]::ReadAllText((Resolve-Path $TermsFile), $utf8)
  gh secret set SOURCE_TERMS --repo $Repo --body $terms 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke lagret SOURCE_TERMS.' }
  Write-Host 'SOURCE_TERMS lagret.'
}

Write-Host ''
$svar = Read-Host 'Publisere nå? (j/n)'
if ($svar -match '^[jJyY]') {
  gh workflow run ci.yml --repo $Repo --ref main
  if ($LASTEXITCODE -ne 0) { throw 'Fikk ikke startet publiseringen.' }
  Write-Host "Startet. Følg med på https://github.com/$Repo/actions"
}
