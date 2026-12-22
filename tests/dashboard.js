// Drives the production dashboard through all 15 pages and the research → directory → CRM → report flow.
// See tests/dashboard.sh. Synthetic fixture data only; every request must stay on 127.0.0.1.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const ORIGIN = "http://127.0.0.1:33124/";
const PAGES = [
  "Overview", "Research Center", "Autonomous Discovery", "Business Directory", "Lead Management", "AI Intelligence",
  "Geographic Coverage", "Reports and Analytics", "Job Scheduler", "Data Sources", "System Monitoring", "Activity Logs",
  "Notifications", "User Management", "Settings",
];

(async () => {
  const browser = await chromium.launch({ channel: "chrome", chromiumSandbox: true });
  const errors = [];
  const watch = (page) => {
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
    page.on("console", (m) => m.type() === "error" && !/status of 4\d\d/.test(m.text()) && errors.push("console: " + m.text()));
    page.on("request", (r) => new URL(r.url()).hostname !== "127.0.0.1" && errors.push("external request " + r.url()));
    page.on("dialog", (d) => d.accept());
  };
  async function signIn(page, email, password) {
    await page.goto(ORIGIN);
    await page.locator("[name=email]").fill(email);
    await page.locator("[name=password]").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
  }
  const nav = async (page, label) => {
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: label, exact: false }).first().click();
    await page.getByRole("heading", { name: label, level: 1 }).waitFor();
    await page.waitForLoadState("networkidle");
  };
  const noErrorState = async (page, where) =>
    assert.equal(await page.getByText("Could not load this section.").count(), 0, "error state on " + where);
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await ctx.newPage();
    watch(page);
    const headers = (await page.goto(ORIGIN)).headers();
    assert.match(headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(headers["x-frame-options"], "DENY");
    await signIn(page, "admin@example.org", process.env.ADMIN_PASSWORD);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => k !== "satkar-theme").length), 0, "no token in storage");
    await page.getByText(/Autonomous research is/).waitFor();

    // Every page loads without an error state.
    for (const label of PAGES) {
      await nav(page, label);
      await noErrorState(page, label);
    }

    // Coverage lists all 77 districts with honest statuses.
    await nav(page, "Geographic Coverage");
    for (const p of ["Koshi", "Madhesh", "Bagmati", "Gandaki", "Lumbini", "Karnali", "Sudurpashchim"])
      await page.getByRole("heading", { name: new RegExp("^" + p + " Pradesh") }).waitFor();
    assert.equal(await page.locator("tbody tr").count(), 77);

    // Manang has two municipality names that differ from OSM: approve them from the district page.
    await page.getByRole("link", { name: "Manang" }).click();
    await page.getByRole("heading", { name: "Manang", level: 1 }).waitFor();
    const approve = page.getByRole("button", { name: "Approve match" });
    await approve.first().waitFor();
    assert.equal(await approve.count(), 2);
    for (let left = 2; left > 0; left--) {
      await approve.first().click();
      await page.waitForFunction((n) => [...document.querySelectorAll("button")].filter((b) => b.textContent === "Approve match").length < n, left);
    }
    await page.getByText("approved", { exact: true }).nth(1).waitFor();
    assert.equal(await page.getByRole("button", { name: "Approve match" }).count(), 0);

    // Queue research for the synthetic district from the Research Center (research is disabled by default).
    await nav(page, "Research Center");
    await page.getByLabel("Manang", { exact: true }).check();
    await page.getByRole("button", { name: "Queue research" }).click();
    await page.getByText(/1 job\(s\) queued \(research is disabled/).waitFor();
    await page.getByRole("cell", { name: /^Manang/ }).first().waitFor();

    // Enable research in Settings, then let the worker process one job.
    await nav(page, "Settings");
    await page.getByRole("switch", { name: "Autonomous research" }).click();
    await page.getByText("On", { exact: true }).first().waitFor();
    execFileSync(process.env.GEO_PYTHON, ["geo/worker.py", "--once"], { stdio: "inherit", timeout: 120000 });
    await nav(page, "Autonomous Discovery");
    await page.getByText("Online", { exact: false }).first().waitFor();

    await nav(page, "Geographic Coverage");
    await page.getByRole("link", { name: "Manang" }).click();
    await page.getByRole("heading", { name: "Manang", level: 1 }).waitFor();
    await page.getByText("Active dataset").waitFor();
    await page.getByText(/^Chame$/).first().waitFor();

    // Directory → add to leads → CRM review, notes and tags.
    await nav(page, "Business Directory");
    await page.getByLabel("District").selectOption("Manang");
    await page.getByText(/page 1 of 1 · 4 rows/).waitFor();
    const first = page.getByRole("checkbox", { name: /^Select / }).first();
    const name = (await first.getAttribute("aria-label")).replace("Select ", "");
    await first.check();
    await page.getByRole("button", { name: "Add selected to leads" }).click();
    await page.getByText(/1 added to Lead Management/).waitFor();
    await nav(page, "Lead Management");
    await page.getByRole("link", { name }).first().click();
    await page.getByRole("heading", { name, level: 1 }).waitFor();
    await page.getByRole("button", { name: "Approve" }).click();
    await page.getByText("approved", { exact: true }).first().waitFor();
    await page.getByLabel("Tags").fill("karnali-trip, priority");
    await page.getByRole("button", { name: "Save notes and tags" }).click();
    await page.getByRole("button", { name: "Generate summary" }).click();
    await page.getByText(/AI is disabled in Settings/).waitFor();
    await page.getByRole("link", { name: "Back to leads" }).click();
    await page.getByText("priority", { exact: true }).first().waitFor();

    // AI intelligence works without any key.
    await nav(page, "AI Intelligence");
    await page.getByLabel("Processed district").selectOption("Manang");
    await page.getByText("Lodging businesses mapped").waitFor();
    await page.getByText(/No AI provider configured/).waitFor();
    // Provider management: zero-cost mode on by default; a provider without a key is Not Configured.
    assert.equal(await page.getByRole("switch", { name: "Zero-cost mode" }).isChecked(), true);
    await page.locator("summary", { hasText: "Add provider" }).click();
    await page.getByLabel("Identifier").fill("anthropic-main");
    await page.getByRole("button", { name: "Add provider" }).click();
    await page.getByText("– Not Configured").waitFor();
    await page.getByText("No API key stored").waitFor();
    assert.equal(await page.getByRole("button", { name: "Test connection" }).isDisabled(), true);
    assert.equal(await page.getByRole("switch", { name: "Enable anthropic-main" }).isDisabled(), true, "enabling needs approval");
    await page.getByRole("button", { name: "Monthly (12 months)" }).click();
    await page.getByText(/Calculated costs multiply/).waitFor();
    await page.screenshot({ path: process.env.E2E_SCREENSHOT_DIR ? process.env.E2E_SCREENSHOT_DIR + "/ai-providers.png" : "/dev/null", fullPage: true }).catch(() => {});

    // Reports: generate, view, CSV download.
    await nav(page, "Reports and Analytics");
    await page.getByText(/not implemented/).first().waitFor();
    await page.getByRole("button", { name: /District coverage/ }).click();
    await page.getByRole("heading", { name: "District coverage", level: 1 }).waitFor();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]);
    assert.equal(download.suggestedFilename(), "district-coverage.csv");

    // Monitoring: real host metrics from the collector, charts, ranges, table view, rules, alert history.
    await nav(page, "System Monitoring");
    await page.getByText("Collector online").waitFor({ timeout: 30000 });
    await page.getByText(require("node:os").hostname(), { exact: true }).waitFor();
    await page.getByText("Host-level metrics", { exact: false }).first().waitFor();
    // Containers are not available in this harness (no Docker): shown as Unavailable, never 0.
    await page.getByText("Docker metrics are not configured").first().waitFor();
    // The first sample has no CPU delta (Unavailable); two more draw a line. Samples every 10 s here.
    const cpuChart = page.locator("figure.chart").filter({ hasText: "CPU utilization" });
    for (let i = 0; i < 12 && !(await cpuChart.locator("path.line").count()); i++) {
      await page.waitForTimeout(5000);
      await page.getByRole("button", { name: "Refresh" }).click();
    }
    await cpuChart.locator("path.line").waitFor();
    // Hover at the latest sample (the right end of the plot area).
    const end = await cpuChart.locator("path.line").evaluate((p) => { const b = p.getBBox(); return { x: b.x + b.width, y: b.y + b.height / 2 }; });
    await cpuChart.locator("svg").hover({ position: { x: end.x - 2, y: end.y } });
    await cpuChart.locator(".tip").getByText(/CPU: \d+%/).waitFor();
    await cpuChart.getByRole("button", { name: "Table" }).click();
    assert.ok((await cpuChart.locator("tbody tr").count()) >= 1);
    await cpuChart.getByRole("button", { name: "Chart" }).click();
    for (const range of ["24 hours", "7 days", "30 days", "1 hour"]) {
      await page.getByRole("button", { name: range, exact: true }).click();
      await page.waitForLoadState("networkidle");
      await noErrorState(page, "monitoring " + range);
    }
    await page.screenshot({ path: process.env.E2E_SCREENSHOT_DIR ? process.env.E2E_SCREENSHOT_DIR + "/monitoring-light.png" : "/dev/null", fullPage: true }).catch(() => {});
    await page.getByLabel("High CPU usage threshold").fill("95");
    await page.getByRole("row", { name: /High CPU usage/ }).getByRole("button", { name: "Save" }).click();
    await page.getByRole("row", { name: /High CPU usage/ }).getByRole("button", { name: "Save" }).and(page.locator("[disabled]")).waitFor();
    assert.equal(await page.getByLabel("High CPU usage threshold").inputValue(), "95");
    await page.getByRole("heading", { name: "Alert history" }).waitFor();

    // Notifications from the completed research job.
    await nav(page, "Notifications");
    await page.getByText(/Research completed for Manang/).waitFor();
    await page.getByRole("button", { name: "Mark all as read" }).click();

    // Dark mode.
    await page.getByRole("button", { name: "Toggle dark mode" }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await page.screenshot({ path: process.env.E2E_SCREENSHOT_DIR ? process.env.E2E_SCREENSHOT_DIR + "/desktop-dark.png" : "/dev/null" }).catch(() => {});
    await nav(page, "System Monitoring");
    await page.locator(".chart path.line").first().waitFor();
    await page.screenshot({ path: process.env.E2E_SCREENSHOT_DIR ? process.env.E2E_SCREENSHOT_DIR + "/monitoring-dark.png" : "/dev/null", fullPage: true }).catch(() => {});

    // Responsive layout: no horizontal page overflow; navigation opens from the menu button.
    await page.setViewportSize({ width: 390, height: 844 });
    for (const label of ["Overview", "Business Directory", "Lead Management", "Geographic Coverage", "Settings", "System Monitoring"]) {
      await page.getByRole("button", { name: "Menu" }).click();
      await nav(page, label);
      // On failure, name the widest elements so the layout bug is easy to find.
      if (await overflow(page)) console.error(await page.evaluate(() => [...document.querySelectorAll("body *")]
        .filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(-6).map((e) => e.tagName + "." + e.className + " " + Math.round(e.getBoundingClientRect().right) + " " + (e.textContent || "").slice(0, 60))));
      assert.equal(await overflow(page), false, "mobile overflow on " + label);
    }
    // The loaded monitoring page (charts, tables) must also fit a phone screen.
    await page.locator(".chart path.line").first().waitFor();
    await page.getByRole("heading", { name: "Alert rules" }).waitFor();
    assert.equal(await overflow(page), false, "mobile overflow on loaded System Monitoring");
    await page.screenshot({ path: process.env.E2E_SCREENSHOT_DIR ? process.env.E2E_SCREENSHOT_DIR + "/monitoring-mobile.png" : "/dev/null", fullPage: true }).catch(() => {});
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByPlaceholder("Password").waitFor();

    // A viewer sees read-only pages and no admin pages.
    const vctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const viewer = await vctx.newPage();
    watch(viewer);
    await signIn(viewer, "viewer@example.org", process.env.VIEWER_PASSWORD);
    const links = await viewer.getByRole("navigation", { name: "Main" }).getByRole("link").allInnerTexts();
    assert.equal(links.length, 12);
    assert.ok(!links.some((l) => /Settings|User Management|System Monitoring/.test(l)));
    for (const hash of ["#/settings", "#/system"]) {
      await viewer.goto(ORIGIN + hash);
      await viewer.getByText("Page not available").waitFor();
    }
    await nav(viewer, "Business Directory");
    assert.equal(await viewer.getByRole("button", { name: "Add selected to leads" }).count(), 0);
    await nav(viewer, "Research Center");
    assert.equal(await viewer.getByRole("button", { name: "Queue research" }).count(), 0);

    assert.deepEqual(errors, []);
    console.log("Dashboard: 15 pages, research → directory → CRM → reports, monitoring (live collector), AI without key, dark mode, mobile and viewer role passed");
  } catch (e) {
    console.error(errors.join("\n"));
    throw e;
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
