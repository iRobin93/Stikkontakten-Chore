<#
  Tømmer DynamoDB-tabellen til frivillig-boten med AWS CLI.

  Bruk (PowerShell):
    .\tom-tabell.ps1                 # standard: "data"
    .\tom-tabell.ps1 -Mode poeng
    .\tom-tabell.ps1 -Mode alt -Table chores -Region eu-north-1
    $env:AWS_PROFILE = "dev"
    .\tom-tabell.ps1

  Moduser:
    data   Sletter alle data (brukere, poeng, oppgaver, møter, forslag, ideer, gjester).
           Beholder innstillinger, jobbstatus, oppgavemaler og møtemaler.  (standard)
    maler  Som "data", men sletter også oppgavemaler og møtemaler.
    poeng  Sletter bare poeng, poenglogg og profiler (ny sesong). Oppgaver og møter blir liggende.
    alt    Sletter ALT, også innstillingene. Kjør /oppsett i Discord etterpå.

  Tar en sikkerhetskopi (on-demand backup) først. Hopp over med -SkipBackup.
#>
param(
  [ValidateSet("data", "maler", "poeng", "alt")]
  [string]$Mode = "data",
  [string]$Table = "chores",
  [string]$Region = "eu-north-1",
  [switch]$SkipBackup
)
$ErrorActionPreference = "Stop"

function Should-Delete([string]$pk) {
  switch ($Mode) {
    "poeng" { return ($pk.StartsWith("USER#") -or $pk.StartsWith("MONTH#")) }
    "data"  { return -not ($pk -eq "CONFIG" -or $pk.StartsWith("JOB#") -or $pk.StartsWith("TEMPLATE#") -or $pk.StartsWith("MEETINGTEMPLATE#")) }
    "maler" { return -not ($pk -eq "CONFIG" -or $pk.StartsWith("JOB#")) }
    "alt"   { return $true }
  }
}

Write-Host "Henter nøkler fra tabellen '$Table' ($Region) ..."
$scan = aws dynamodb scan --table-name $Table --region $Region --projection-expression "PK, SK" --output json | Out-String
if ($LASTEXITCODE -ne 0) { throw "Scan feilet. Sjekk tabellnavn, region og at du er logget inn (aws sts get-caller-identity)." }
$items = @((ConvertFrom-Json $scan).Items)
$toDelete = @($items | Where-Object { Should-Delete $_.PK.S })

Write-Host ""
Write-Host "Modus: $Mode"
Write-Host "Rader i tabellen: $($items.Count)"
Write-Host "Rader som slettes: $($toDelete.Count)"
$toDelete | Group-Object { ($_.PK.S -split "#")[0] } | Sort-Object Name |
  ForEach-Object { Write-Host ("  {0,-16} {1}" -f $_.Name, $_.Count) }
if ($toDelete.Count -eq 0) { Write-Host "Ingenting å slette."; exit 0 }

Write-Host ""
$answer = Read-Host "Skriv tabellnavnet ($Table) for å slette for godt"
if ($answer -ne $Table) { Write-Host "Avbrutt. Ingenting er slettet."; exit 1 }

if (-not $SkipBackup) {
  $name = "$Table-for-tomming-" + (Get-Date -Format "yyyyMMdd-HHmmss")
  Write-Host "Tar sikkerhetskopi '$name' ..."
  aws dynamodb create-backup --table-name $Table --region $Region --backup-name $name --output text --query "BackupDetails.BackupArn"
  if ($LASTEXITCODE -ne 0) { throw "Sikkerhetskopien feilet (mangler du dynamodb:CreateBackup?). Ingenting er slettet. Kjør med -SkipBackup for å hoppe over." }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) "dynamo-batch-$PID.json"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$done = 0
try {
  for ($i = 0; $i -lt $toDelete.Count; $i += 25) {
    $last = [Math]::Min($i + 24, $toDelete.Count - 1)
    $requests = @($toDelete[$i..$last] | ForEach-Object {
        @{ DeleteRequest = @{ Key = @{ PK = @{ S = $_.PK.S }; SK = @{ S = $_.SK.S } } } }
      })
    $body = @{ $Table = $requests }
    $attempt = 0
    while ($true) {
      [System.IO.File]::WriteAllText($tmp, ($body | ConvertTo-Json -Depth 10 -Compress), $utf8)
      $out = aws dynamodb batch-write-item --region $Region --request-items "file://$tmp" --output json | Out-String
      if ($LASTEXITCODE -ne 0) { throw "batch-write-item feilet etter $done slettede rader." }
      $left = (ConvertFrom-Json $out).UnprocessedItems.$Table
      if (-not $left) { break }
      $attempt++
      if ($attempt -gt 8) { throw "DynamoDB ga opp etter flere forsøk. $done rader slettet. Kjør skriptet igjen for resten." }
      Start-Sleep -Milliseconds (250 * $attempt)
      $body = @{ $Table = @($left) }
    }
    $done += $requests.Count
    Write-Progress -Activity "Sletter rader" -Status "$done av $($toDelete.Count)" -PercentComplete ($done * 100 / $toDelete.Count)
  }
}
finally {
  Remove-Item $tmp -ErrorAction SilentlyContinue
}
Write-Progress -Activity "Sletter rader" -Completed
Write-Host "Ferdig. $done rader slettet fra '$Table'."
