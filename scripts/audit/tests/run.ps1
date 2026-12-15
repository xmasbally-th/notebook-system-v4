# Run from any location with a locally cached PostgreSQL 17 Docker image.
param([string]$Image = 'public.ecr.aws/supabase/postgres:17.12.0.006')
$ErrorActionPreference = 'Stop'
$fixture = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'fixture.sql')
$query = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot '../history.sql')
$expected = Get-Content -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'history.expected')
$bootstrap = @'
initdb -D /tmp/data -A trust --locale=C --encoding=UTF8 >/dev/null
pg_ctl -D /tmp/data -o "-c listen_addresses= -k /tmp" -w -l /tmp/test.log start >/dev/null
createdb -h /tmp history_fixture
psql -XqAt -h /tmp -v ON_ERROR_STOP=1 -d history_fixture
'@
$actual = ($fixture + "`n" + $query + "`n" + $query) |
    docker run --rm -i --network none --pull never --tmpfs /tmp --user postgres --entrypoint sh $Image -ec ($bootstrap.Replace("`r", ""))
if ($LASTEXITCODE -ne 0) { throw 'Synthetic PostgreSQL run failed' }
if (Compare-Object -ReferenceObject ($expected + $expected) -DifferenceObject $actual -SyncWindow 0) {
    throw 'Unexpected synthetic history counts'
}
Write-Output "PASS 2 x $($expected.Length) synthetic aggregate rows match"
