// Runs the database migration inside AWS, as a one-off container task.
// Builds the owner connection string from separate values so the password RDS rotates is read fresh each time, and
// is never written anywhere. Only this task receives it; the web service and the jobs never do.
const need = (name) => {
  const v = process.env[name];
  if (!v) { console.error(`[migrate] ${name} is not set.`); process.exit(1); }
  return v;
};
const url = new URL("postgres://localhost");
url.hostname = need("LT_DB_HOST");
url.port = process.env.LT_DB_PORT || "5432";
url.pathname = "/" + need("LT_DB_NAME");
url.username = encodeURIComponent(need("LT_DB_OWNER"));
url.password = encodeURIComponent(need("LT_DB_OWNER_PASSWORD"));
process.env.DATABASE_URL = process.env.DATABASE_URL_UNPOOLED = url.href;
delete process.env.LT_DB_OWNER_PASSWORD;

await import("../../scripts/migrate.mjs");
// The synthetic dataset belongs in dev and staging only.
if (!process.exitCode && process.env.LT_SEED_DEMO === "true") await import("../../scripts/seed.mjs");
