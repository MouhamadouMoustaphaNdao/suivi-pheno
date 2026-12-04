Set-Location "C:\Users\7MAKSACOD PC\suivi-pheno\apps\api"

# ---------- 1. Identifiants (lus dans .env, jamais affichés) ----------
$cfg = @{}
if (-not (Test-Path ".env")) { throw "Fichier .env introuvable dans le dossier courant." }

Get-Content .env | ForEach-Object {
  if ($_ -match '^\s*([^#=]+?)\s*=\s*(.*?)\s*$') {
    $key = $matches[1]
    $val = $matches[2].Trim('"').Trim("'")
    $cfg[$key] = $val
  }
}

$clientId     = $cfg["CDSE_CLIENT_ID"]
$clientSecret = $cfg["CDSE_CLIENT_SECRET"]

if ([string]::IsNullOrWhiteSpace($clientId) -or [string]::IsNullOrWhiteSpace($clientSecret)) {
  throw "CDSE_CLIENT_ID ou CDSE_CLIENT_SECRET manquant dans .env."
}

# ---------- 2. Géométrie de la parcelle CSS (depuis ton API) ----------
$parcel = (Invoke-RestMethod -Uri "http://localhost:3001/parcels").parcels |
  Where-Object { $_.name -eq "V31 A3" } | Select-Object -First 1
if (-not $parcel) { throw "Parcelle CSS introuvable : vérifie le nom dans l'appli." }
"Parcelle : " + $parcel.name + " (" + $parcel.area_ha + " ha)"

$geom = $parcel.geometry
$pts  = if ($geom.type -eq "Polygon") { $geom.coordinates[0] } else { $geom.coordinates[0][0] }
$lons = $pts | ForEach-Object { $_[0] }
$lats = $pts | ForEach-Object { $_[1] }
$bbox = @(
  ($lons | Measure-Object -Minimum).Minimum, ($lats | Measure-Object -Minimum).Minimum,
  ($lons | Measure-Object -Maximum).Maximum, ($lats | Measure-Object -Maximum).Maximum
)

# ---------- 3. Token ----------
$tokResponse = Invoke-RestMethod -Method Post `
  -Uri "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token" `
  -Body @{
    grant_type    = "client_credentials"
    client_id     = $clientId
    client_secret = $clientSecret
  }

$tok = $tokResponse.access_token
if ([string]::IsNullOrWhiteSpace($tok)) {
  throw "Impossible d'obtenir access_token depuis Copernicus."
}
$h = @{ Authorization = "Bearer $tok" }

# ---------- 4. Images Sentinel-2 L2A disponibles depuis le 25 novembre ----------
"`n=== Images disponibles sur la zone ==="
$cat = @{
  collections = @("sentinel-2-l2a")
  datetime    = "2026-11-25T00:00:00Z/2026-12-03T23:59:59Z"
  bbox        = $bbox
  limit       = 50
} | ConvertTo-Json -Depth 5

try {
  $r = Invoke-RestMethod -Method Post -Uri "https://sh.dataspace.copernicus.eu/api/v1/catalog/1.0.0/search" `
    -Headers $h -ContentType "application/json" -Body $cat
  $r.features | ForEach-Object {
    [pscustomobject]@{
      Date       = $_.properties.datetime
      Nuages_pct = $_.properties.'eo:cloud_cover'
      Image      = $_.id
    }
  } | Sort-Object Date | Format-Table -AutoSize
  "Images trouvées : " + $r.features.Count
} catch {
  $code = $_.Exception.Response.StatusCode
  "Catalogue : erreur HTTP " + ($(if ($code) { $code } else { $_.Exception.Message }))
}

# ---------- 5. NDVI / NDMI jour par jour ----------
"`n=== NDVI / NDMI par jour ==="
$evalscript = @'
//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B04","B08","B8A","B11","SCL","dataMask"] }],
    output: [
      { id: "ndvi", bands: 1 },
      { id: "ndmi", bands: 1 },
      { id: "dataMask", bands: 1 }
    ]
  };
}
function evaluatePixel(s) {
  const clear = [4,5,6].includes(s.SCL) ? 1 : 0;
  const denomNdvi = s.B08 + s.B04;
  const denomNdmi = s.B8A + s.B11;
  return {
    ndvi: [denomNdvi === 0 ? 0 : (s.B08 - s.B04) / denomNdvi],
    ndmi: [denomNdmi === 0 ? 0 : (s.B8A - s.B11) / denomNdmi],
    dataMask: [s.dataMask * clear]
  };
}
'@

$body = @{
  input = @{
    bounds = @{ geometry = $geom; properties = @{ crs = "http://www.opengis.net/def/crs/EPSG/0/4326" } }
    data   = @(@{ type = "sentinel-2-l2a"; dataFilter = @{ maxCloudCoverage = 80 } })
  }
  aggregation = @{
    timeRange           = @{ from = "2026-11-25T00:00:00Z"; to = "2026-12-03T23:59:59Z" }
    aggregationInterval = @{ of = "P1D" }
    evalscript          = $evalscript
    resx                = 0.0001
    resy                = 0.0001
  }
  calculations = @{ default = @{} }
} | ConvertTo-Json -Depth 12

try {
  $s = Invoke-RestMethod -Method Post -Uri "https://sh.dataspace.copernicus.eu/api/v1/statistics" `
    -Headers $h -ContentType "application/json" -Body $body
  $s.data | ForEach-Object {
    $n = $_.outputs.ndvi.bands.B0.stats
    $m = $_.outputs.ndmi.bands.B0.stats
    $valid = $n.sampleCount - $n.noDataCount
    [pscustomobject]@{
      Jour          = $_.interval.from.Substring(0, 10)
      PixelsValides = "$valid / $($n.sampleCount)"
      NDVI          = if ($valid -gt 0) { [math]::Round($n.mean, 3) } else { "-" }
      NDMI          = if ($valid -gt 0) { [math]::Round($m.mean, 3) } else { "-" }
    }
  } | Format-Table -AutoSize
} catch {
  $code = $_.Exception.Response.StatusCode
  "Statistiques : erreur HTTP " + ($(if ($code) { $code } else { $_.Exception.Message }))
}