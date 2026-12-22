// Reports and evidence packages: prepared on the server (../documents.ts), saved here, and logged as an action.
import type { ReportId } from "../../data/reportList";
import { download } from "../components";
import { prepareDocument } from "../documents";
import type { useApp } from "../ctx";

type App = ReturnType<typeof useApp>;
export interface ReportParams { from?: number; to?: number; product?: string; branch?: string }

/** Has the server prepare a PDF and saves it. Null when it is not ready yet; it then waits under Documents. */
async function savePdf(app: App, kind: "report" | "evidence_package", subject: string, params: ReportParams, fileName: string) {
  app.toast(`The server is preparing your ${kind === "report" ? "report" : "evidence package"}…`, "info");
  const f = await prepareDocument(kind, subject, { ...params });
  if (f) download(fileName, f.bytes as BlobPart, "application/pdf"); else app.toast("Still being prepared. You will find it under Reports & Examinations, Documents.", "info");
  return f;
}

/** Downloads a report and, for roles that may export, records that it was generated. Returns false when it failed or is not ready. */
export async function saveReport(app: App, id: ReportId, p: ReportParams, fileName: string, format: "pdf" | "csv" = "pdf"): Promise<boolean> {
  try {
    let contentHash: string | undefined;
    if (format === "csv") download(fileName, (await app.fetchView<{ csv: string }>("report", { id, format, ...p })).csv, "text/csv");
    else { const f = await savePdf(app, "report", id, p, fileName); if (!f) return false; contentHash = f.hash; }
    if (app.can("export_reports")) void app.act("report.generated", { report: id, format, contentHash, filters: { product: p.product, branch: p.branch } });
    return true;
  } catch (e) { app.toast("Could not generate the report: " + (e as Error).message, "error"); return false; }
}

export async function saveEvidencePackage(app: App, complaintId: string): Promise<void> {
  try {
    const f = await savePdf(app, "evidence_package", complaintId, {}, `LendTrace_Evidence_Package_${complaintId}.pdf`); if (!f) return;
    app.toast("Evidence package downloaded");
    void app.act("report.generated", { report: "evidence_package", format: "pdf", subject: complaintId, contentHash: f.hash });
  } catch (e) { app.toast("Could not generate the package: " + (e as Error).message, "error"); }
}
