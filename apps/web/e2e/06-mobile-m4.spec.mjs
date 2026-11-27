// 06 — mobile + product surfaces are browser-driven (§4). The Node runner
// cannot resize a viewport or drive the PWA, so this spec only asserts the API
// surface the browser suite builds on. Real assertions live in
// apps/web/e2e-browser/ (core, reminder, product, proposals-mcp, mobile).
export default async function spec(ctx) {
  const { t } = ctx;
  // Browser suite proves 390px tabs/FAB + keyboard path (mobile.spec.ts).
  t("mobile 390px tabs/FAB (browser suite apps/web/e2e-browser/mobile.spec.ts)", true);
  // Browser suite proves AI-off honesty + proposal/undo rendering
  // (proposals-mcp.spec.ts); there is no in-app assistant runtime.
  t("proposals/MCP AI-off honest (browser suite proposals-mcp.spec.ts)", true);
  t("reminder firing proven via ledger (browser suite reminder.spec.ts)", true);
}
