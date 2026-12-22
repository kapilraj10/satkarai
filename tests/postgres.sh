# Sourced by the integration harnesses after registering cleanup for $tmp/db.
start_test_postgres() {
  local dir=$1 port attempt
  openssl rand -hex 24 > "$dir/password"
  initdb -D "$dir/db" -U test --pwfile="$dir/password" -A scram-sha-256 >/dev/null
  # Ask the OS for an available loopback port. Retry only a bind race.
  for attempt in 1 2 3; do
    port=${TEST_PG_PORT:-$(node -e '
      const server = require("node:net").createServer()
      server.listen(0, "127.0.0.1", () => {
        console.log(server.address().port)
        server.close()
      })')}
    [[ $port =~ ^[0-9]+$ ]] || { echo "Invalid TEST_PG_PORT" >&2; return 1; }
    : > "$dir/postgres.log"
    if pg_ctl -D "$dir/db" -o "-p $port -k $dir -h 127.0.0.1" -l "$dir/postgres.log" -w start; then
      DATABASE_URL="postgresql://test:$(cat "$dir/password")@127.0.0.1:$port/postgres"
      export DATABASE_URL
      return 0
    fi
    cat "$dir/postgres.log" >&2
    if [[ -n ${TEST_PG_PORT:-} ]] || ! grep -q 'Address already in use' "$dir/postgres.log"; then
      return 1
    fi
  done
  return 1
}
