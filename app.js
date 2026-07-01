import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 8000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'static')));

// ---------------------------------------------------------------------------
// Configuration (all injected by the Databricks Apps runtime)
// ---------------------------------------------------------------------------
function getHost() {
  let host = process.env.DATABRICKS_HOST || '';
  if (host && !host.startsWith('http')) host = `https://${host}`;
  return host.replace(/\/$/, '');
}

// The SQL warehouse resource injects its id. Support both common env names.
function getWarehouseId() {
  return (
    process.env.DATABRICKS_WAREHOUSE_ID ||
    process.env.DATABRICKS_SQL_WAREHOUSE_ID ||
    ''
  );
}

// ---------------------------------------------------------------------------
// Authentication
//  1) Prefer the end-user's on-behalf-of token (x-forwarded-access-token) so
//     Unity Catalog governance reflects the logged-in user.
//  2) Fall back to the app service principal via OAuth client-credentials.
// ---------------------------------------------------------------------------
let spTokenCache = { token: null, expiresAt: 0 };

async function getServicePrincipalToken() {
  const now = Date.now();
  if (spTokenCache.token && now < spTokenCache.expiresAt - 60_000) {
    return spTokenCache.token;
  }
  const clientId = process.env.DATABRICKS_CLIENT_ID;
  const clientSecret = process.env.DATABRICKS_CLIENT_SECRET;
  const host = getHost();
  if (!clientId || !clientSecret || !host) {
    throw new Error('Service principal credentials or host not available.');
  }
  const res = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'all-apis',
    }),
  });
  if (!res.ok) {
    throw new Error(`OAuth token request failed (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  spTokenCache = {
    token: data.access_token,
    expiresAt: now + (data.expires_in || 3600) * 1000,
  };
  return data.access_token;
}

// Resolve a bearer token + a label describing which identity is used.
async function resolveAuth(req) {
  const userToken = req.header('x-forwarded-access-token');
  if (userToken) return { token: userToken, identity: 'user' };
  const token = await getServicePrincipalToken();
  return { token, identity: 'service-principal' };
}

// ---------------------------------------------------------------------------
// SQL Statement Execution API helper
// ---------------------------------------------------------------------------
async function runSql(req, statement, { catalog, schema } = {}) {
  const host = getHost();
  const warehouseId = getWarehouseId();
  if (!warehouseId) throw new Error('No SQL warehouse configured (DATABRICKS_WAREHOUSE_ID).');
  const { token, identity } = await resolveAuth(req);

  const body = {
    warehouse_id: warehouseId,
    statement,
    wait_timeout: '50s',
    on_wait_timeout: 'CANCEL',
    format: 'JSON_ARRAY',
    disposition: 'INLINE',
  };
  if (catalog) body.catalog = catalog;
  if (schema) body.schema = schema;

  const res = await fetch(`${host}/api/2.0/sql/statements`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.message || `SQL API error (${res.status})`);
  }
  const status = data.status?.state;
  if (status === 'FAILED' || status === 'CANCELED' || status === 'CLOSED') {
    throw new Error(data.status?.error?.message || `Statement ${status}`);
  }
  const columns = (data.manifest?.schema?.columns || []).map((c) => c.name);
  const rows = data.result?.data_array || [];
  return { columns, rows, identity, statementId: data.statement_id };
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    host: getHost() || null,
    warehouseConfigured: Boolean(getWarehouseId()),
  });
});

// List catalogs
app.get('/api/catalogs', async (req, res) => {
  try {
    const out = await runSql(req, 'SHOW CATALOGS');
    const catalogs = out.rows.map((r) => r[0]);
    res.json({ catalogs, identity: out.identity });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List schemas in a catalog
app.get('/api/schemas', async (req, res) => {
  const { catalog } = req.query;
  if (!catalog) return res.status(400).json({ error: 'catalog is required' });
  try {
    const out = await runSql(req, `SHOW SCHEMAS IN \`${catalog}\``);
    const schemas = out.rows.map((r) => r[0]);
    res.json({ schemas, identity: out.identity });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List tables in a catalog.schema
app.get('/api/tables', async (req, res) => {
  const { catalog, schema } = req.query;
  if (!catalog || !schema) {
    return res.status(400).json({ error: 'catalog and schema are required' });
  }
  try {
    const out = await runSql(req, `SHOW TABLES IN \`${catalog}\`.\`${schema}\``);
    // SHOW TABLES columns: database (schema), tableName, isTemporary
    const tables = out.rows.map((r) => ({ schema: r[0], name: r[1], isTemporary: r[2] }));
    res.json({ tables, identity: out.identity });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Run an arbitrary SQL query
app.post('/api/query', async (req, res) => {
  const { sql, catalog, schema } = req.body || {};
  if (!sql || !sql.trim()) return res.status(400).json({ error: 'sql is required' });
  try {
    const out = await runSql(req, sql, { catalog, schema });
    res.json({
      columns: out.columns,
      rows: out.rows,
      rowCount: out.rows.length,
      identity: out.identity,
      statementId: out.statementId,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'static', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`UC Table Explorer listening on port ${PORT}`);
  console.log(`Host: ${getHost() || '(not set)'}`);
  console.log(`Warehouse: ${getWarehouseId() || '(not set)'}`);
});
