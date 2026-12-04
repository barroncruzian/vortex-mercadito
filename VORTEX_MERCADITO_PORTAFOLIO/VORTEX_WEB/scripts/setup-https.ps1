$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$CertDir = Join-Path $ProjectRoot 'certs'
New-Item -ItemType Directory -Force -Path $CertDir | Out-Null

$mkcert = Get-Command mkcert -ErrorAction SilentlyContinue
if (-not $mkcert) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) {
    Write-Host 'No se encontró mkcert ni winget.' -ForegroundColor Red
    Write-Host 'Instala mkcert desde https://github.com/FiloSottile/mkcert y vuelve a ejecutar este script.'
    exit 1
  }
  Write-Host 'Instalando mkcert...' -ForegroundColor Cyan
  winget install --id FiloSottile.mkcert -e --accept-package-agreements --accept-source-agreements
  $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
  $mkcert = Get-Command mkcert -ErrorAction SilentlyContinue
  if (-not $mkcert) {
    $candidate = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\mkcert.exe'
    if (Test-Path $candidate) { $mkcert = @{ Source = $candidate } }
  }
  if (-not $mkcert) { throw 'mkcert se instaló, pero no aparece en PATH. Cierra y abre PowerShell y vuelve a ejecutar npm run setup:https.' }
}

$ip = $null
try {
  $route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop |
    Sort-Object RouteMetric | Select-Object -First 1
  if ($route) {
    $ip = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $route.InterfaceIndex -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
      Select-Object -First 1 -ExpandProperty IPAddress
  }
} catch {}
if (-not $ip) {
  $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.InterfaceOperationalStatus -eq 'Up' } |
    Select-Object -First 1 -ExpandProperty IPAddress
}
if (-not $ip) { throw 'No pude detectar la IP local. Conecta el equipo a la red y vuelve a intentarlo.' }

$key = Join-Path $CertDir 'vortex-key.pem'
$cert = Join-Path $CertDir 'vortex-cert.pem'
& $mkcert.Source -install
if ($LASTEXITCODE -ne 0) { throw 'mkcert no pudo instalar la autoridad certificadora local.' }
& $mkcert.Source -key-file $key -cert-file $cert 'localhost' '127.0.0.1' '::1' $ip
if ($LASTEXITCODE -ne 0) { throw 'No se pudo generar el certificado HTTPS.' }

$caroot = (& $mkcert.Source -CAROOT).Trim()
$rootCert = Join-Path $caroot 'rootCA.pem'
if (Test-Path $rootCert) { Copy-Item $rootCert (Join-Path $CertDir 'rootCA.pem') -Force }

Write-Host ''
Write-Host 'HTTPS local configurado correctamente.' -ForegroundColor Green
Write-Host "En esta computadora: https://${ip}:5173"
Write-Host "Certificado raíz público para los otros dispositivos: $CertDir\rootCA.pem"
Write-Host 'IMPORTANTE: instala rootCA.pem como certificado raíz de confianza en cada teléfono/PC que abra VORTEX.' -ForegroundColor Yellow
Write-Host 'Nunca compartas rootCA-key.pem. Ese archivo permanece en la computadora que ejecutó mkcert.' -ForegroundColor Yellow
Write-Host 'Después ejecuta: npm start'
