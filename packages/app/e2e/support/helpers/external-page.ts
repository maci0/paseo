import type { Locator, Route } from "@playwright/test";

export async function expectExternalPage(action: Locator, url: string | RegExp): Promise<void> {
  const context = action.page().context();
  const fulfill = (route: Route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<title>External page</title>" });
  await context.route(url, fulfill);
  try {
    const [opened] = await Promise.all([
      context.waitForEvent("page", { timeout: 10_000 }),
      action.click(),
    ]);
    try {
      await opened.waitForURL(url, { timeout: 10_000 });
    } finally {
      await opened.close();
    }
  } finally {
    await context.unroute(url, fulfill);
  }
}
