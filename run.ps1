$ErrorActionPreference = "Stop"
$jdkBin = Join-Path $env:USERPROFILE ".jdks\jdk-21.0.13.1+2\bin"
$javac = Join-Path $jdkBin "javac.exe"
$java = Join-Path $jdkBin "java.exe"

New-Item -ItemType Directory -Force -Path "out" | Out-Null
$sources = Get-ChildItem -Path "src" -Filter "*.java" -Recurse | ForEach-Object { $_.FullName }
& $javac -d "out" @sources
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
Write-Host "Compiled Java sources successfully. Starting BuzzBeat on http://localhost:8080 ..."
& $java -cp "out" com.partyjukebox.PartyJukeboxServer
