// GET /api/health — liveness for the LendTrace demo ingestion service.
export default function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  res.status(200).json({ service: "lendtrace-ingest", status: "ok", mode: "prototype (stateless, synthetic data only)", time: new Date().toISOString() });
}
