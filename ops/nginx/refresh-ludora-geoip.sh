#!/bin/bash
set -euo pipefail

database_dir=/var/lib/ludora-geoip
database="$database_dir/country.mmdb"
install -d -m 0755 -- "$database_dir"

exec 9>"$database_dir/.refresh.lock"
if ! flock --timeout 120 9; then
    printf 'Could not acquire the Ludora GeoIP refresh lock\n' >&2
    exit 1
fi

release=$(date -u +%Y-%m)
work_dir=$(mktemp -d -- "$database_dir/.refresh.XXXXXXXX")
archive="$work_dir/country.mmdb.gz"
staged_database="$work_dir/country.mmdb"

cleanup() {
    local status=$?
    rm -f -- "$archive" "$staged_database"
    rmdir -- "$work_dir"
    if (( status != 0 )); then
        printf 'Ludora GeoIP refresh failed for %s\n' "$release" >&2
    fi
}
trap cleanup EXIT

validate_country() {
    local ip=$1 expected=$2 result
    if ! result=$(mmdblookup --file "$staged_database" --ip "$ip" country iso_code); then
        printf 'GeoIP lookup failed for %s\n' "$ip" >&2
        return 1
    fi
    if [[ "$result" != *\""$expected"\"* ]]; then
        printf 'GeoIP lookup for %s expected %s, received %s\n' "$ip" "$expected" "$result" >&2
        return 1
    fi
}

printf 'Downloading DB-IP Country Lite release %s\n' "$release"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --retry 3 --retry-max-time 90 --connect-timeout 10 --max-time 30 --max-filesize 33554432 \
    --output "$archive" \
    "https://download.db-ip.com/free/dbip-country-lite-${release}.mmdb.gz"

# gzip verifies the checksum and stream length during decompression.
gzip -dc -- "$archive" > "$staged_database"
validate_country 114.114.114.114 CN
validate_country 2400:3200::1 CN
validate_country 200.33.146.193 MX
validate_country 202.181.174.1 HK
validate_country 202.175.3.8 MO
printf 'Validated DB-IP Country Lite release %s for CN (IPv4 and IPv6), MX, HK, and MO\n' "$release"

chmod 0644 -- "$staged_database"
mv -fT -- "$staged_database" "$database"
printf 'Replaced %s with DB-IP Country Lite release %s\n' "$database" "$release"
