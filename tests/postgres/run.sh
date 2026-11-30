#!/usr/bin/env bash
set -Eeuo pipefail

# tests/postgres/run.sh
# Ejecuta dos veces la migración y después la suite SQL.
# Solo admite una base desechable llamada almendras_test.

ROOT="$(cd "$(dirname "\${BASH_SOURCE[0]}")/../.." && pwd)"
: "\${DATABASE_URL:?ERROR: define DATABASE_URL para PostgreSQL de pruebas}"

MIGRATION="$ROOT/database/001_initial_v1.1.sql"
TESTS="$ROOT/tests/postgres/001_initial_v1.1.test.sql"
PSQL=(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1)

echo "Comprobando conexión PostgreSQL..."
DB_NAME="$("\${PSQL[@]}" -At -c "SELECT current_database();")"

if [[ "$DB_NAME" != "almendras_test" ]]; then
  echo "ERROR: base no autorizada: $DB_NAME"
  echo "Esta suite solo puede ejecutarse en almendras_test."
  exit 2
fi

[[ -f "$MIGRATION" ]] || { echo "ERROR: falta $MIGRATION"; exit 3; }
[[ -f "$TESTS" ]] || { echo "ERROR: falta $TESTS"; exit 4; }

echo "Base aislada confirmada: $DB_NAME"
echo "PASO 1/3 - Primera ejecución de migración"
"\${PSQL[@]}" -f "$MIGRATION"

echo "PASO 2/3 - Segunda ejecución de migración (P02)"
"\${PSQL[@]}" -f "$MIGRATION"

echo "PASO 3/3 - Suite de pruebas P01-P17"
"\${PSQL[@]}" -f "$TESTS"

echo "Ejecución finalizada."
