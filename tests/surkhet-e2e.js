// Drives the production dashboard against the real Surkhet version. See surkhet-e2e.sh.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", chromiumSandbox: true });
  let page;
  const errors = [];
  try {
    page = await browser.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.hostname !== "127.0.0.1") errors.push("external request " + u.href);
    });
    await page.goto("http://127.0.0.1:" + (process.env.TEST_WEB_PORT || 33123) + "/");
    await page.waitForTimeout(800);
    await page.locator("[name=email]").fill("e2e@example.org");
    await page.locator("[name=password]").fill(process.env.E2E_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: "Autonomous Discovery" }).click();

    // The earlier 10-listing Overpass sample is not opened as a current result.
    await page.getByText(/Earlier searches keep their stored results/).waitFor();
    assert.equal(await page.getByText("Earlier sample 1", { exact: true }).count(), 0);

    const short = process.env.E2E_VERSION.slice(0, 12);
    const option = page.locator("option", { hasText: "OpenStreetMap offline · Surkhet · snapshot 2026-12-20" });
    assert.equal(await option.count(), 1);
    await page.getByLabel("Provider").selectOption({ value: "geofabrik-nepal" });
    await page.getByText(/Covers Surkhet district only/).waitFor();
    await page.getByText("version " + short, { exact: false }).waitFor();
    await page.getByLabel("Province", { exact: true }).selectOption({ label: "Karnali Pradesh" });
    await page.getByLabel("All districts").selectOption({ label: "Surkhet" });
    await page.getByText("Search Hotels", { exact: true }).click();
    await page.getByText(/GEOFABRIK-NEPAL \/ COMPLETED/).waitFor();
    const label = await page.locator(".source").innerText();
    assert.match(label, new RegExp("Geofabrik snapshot 2026-12-20 · " + short + " · current"));
    const summary = await page.getByText(/properties · page/).innerText();
    const links = await page.locator("tbody a").evaluateAll((a) => a.map((x) => x.href));
    assert.ok(links.length > 0 && links.every((h) => /^https:\/\/www\.openstreetmap\.org\/(node|way)\/\d+$/.test(h)));
    const eligibility = await page.locator("tbody tr td:last-child").allInnerTexts();
    assert.ok(eligibility.every((t) => /Email · Missing/.test(t) && /SMS · Missing/.test(t)));
    assert.equal(await page.getByText("Imported", { exact: true }).count(), 0, "no automatic import");
    if (process.env.E2E_SCREENSHOT) await page.screenshot({ path: process.env.E2E_SCREENSHOT, fullPage: true });

    const name = await page.locator("tbody tr b").first().innerText();
    await page.locator("tbody input[type=checkbox]").first().check();
    await page.getByText("Import reviewed (1)", { exact: true }).click();
    await page.getByText(/1 reviewed listings imported/).waitFor();

    // Opening the earlier sample shows it clearly as a stale live sample.
    await page.getByLabel("Recent searches").selectOption({ value: process.env.E2E_OLD_JOB });
    await page.getByText(/Earlier live Overpass sample, capped at 10 features/).waitFor();
    assert.match(await page.locator(".source").innerText(), /Overpass live sample · max 10 features/);

    await page.getByRole("link", { name: "Lead Management" }).click();
    await page.getByText(name).first().waitFor();
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ e2e: "passed", label, summary, imported: name, osmLinksOnPage: links.length }));
  } catch (e) {
    console.error("PAGE ERRORS", errors);
    if (page) console.error("PAGE TEXT\n" + (await page.locator("body").innerText().catch(() => "")));
    throw e;
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
