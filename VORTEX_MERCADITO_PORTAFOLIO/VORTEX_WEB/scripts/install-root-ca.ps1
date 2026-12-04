param([Parameter(Mandatory=$true)][string]$CertificatePath)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $CertificatePath)) { throw "No existe el certificado: $CertificatePath" }
Import-Certificate -FilePath (Resolve-Path $CertificatePath) -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
Write-Host 'Certificado raíz instalado para este usuario. Cierra y vuelve a abrir Chrome/Edge.' -ForegroundColor Green
