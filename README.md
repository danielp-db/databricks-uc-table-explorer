# Unity Catalog Table Explorer — Databricks App

A minimal Node.js / Express [Databricks App](https://docs.databricks.com/dev-tools/databricks-apps/index.html) that lets you browse Unity Catalog and run ad-hoc SQL — no hardcoded tokens.

## Features

- **List** catalogs → schemas → tables (drill-down via `SHOW CATALOGS / SCHEMAS / TABLES`).
- **Preview** a table's first 100 rows with one click.
- **Query** — a SQL editor that runs arbitrary statements and renders the results in a grid.
- **Governed auth** — prefers the end-user on-behalf-of token (`x-forwarded-access-token`) so Unity Catalog permissions reflect the logged-in user, and falls back to the app service principal via OAuth client-credentials.

## Architecture

- `app.js` — Express server exposing a small JSON API (`/api/catalogs`, `/api/schemas`, `/api/tables`, `/api/query`, `/api/health`).
- `static/index.html` — a dependency-free single-page frontend.
- All data access goes through the [SQL Statement Execution API](https://docs.databricks.com/api/workspace/statementexecution) (`/api/2.0/sql/statements`) against a bound serverless SQL Warehouse.

## Configuration

The app is driven entirely by environment variables injected by the Databricks Apps runtime — nothing is hardcoded.

| Variable | Source | Purpose |
|----------|--------|---------|
| `DATABRICKS_HOST` | runtime | Workspace URL |
| `DATABRICKS_WAREHOUSE_ID` / `DATABRICKS_SQL_WAREHOUSE_ID` | `sql-warehouse` resource | SQL Warehouse to execute against |
| `DATABRICKS_CLIENT_ID` / `DATABRICKS_CLIENT_SECRET` | runtime | Service principal (fallback auth) |

`app.yaml` binds the SQL Warehouse as a resource:

```yaml
command: ['npm', 'run', 'start']
env:
  - name: 'DATABRICKS_WAREHOUSE_ID'
    valueFrom: 'sql-warehouse'
```

## Deploy

1. Create a Databricks App and attach a serverless SQL Warehouse as a resource with key `sql-warehouse` (permission `CAN_USE`).
2. Enable **user authorization** and add the `sql` scope so on-behalf-of tokens can call the SQL API.
3. Sync and deploy:

```bash
databricks sync . /Workspace/Users/<you>/uc-table-explorer --profile <profile>
databricks apps deploy uc-table-explorer \
  --source-code-path /Workspace/Users/<you>/uc-table-explorer --profile <profile>
```

## Notes

- In the browser, users authenticate via Databricks OAuth; their own Unity Catalog grants apply.
- If you rely on the service-principal fallback (e.g. background/API calls), grant the SP `USE CATALOG` / `USE SCHEMA` / `SELECT` on target objects, and `CAN_USE` on the warehouse.

## License

MIT
