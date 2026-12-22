const { chromium } = require("playwright-core");
(async () => {
  const browser = await chromium.launch({
    channel: "chrome",
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(7000);
    page.on("pageerror", (err) => console.error(err.message));
    await page.goto("http://127.0.0.1:33221/");
    const click = (text) =>
      page.getByText(text, { exact: true }).first().click();
    const fill = (key, value) =>
      page
        .locator("[name=" + key + "]")
        .first()
        .fill(value);
    await page.waitForTimeout(800);
    await fill("email", "check@example.org");
    await fill("password", process.env.CHECK_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await page.getByRole("link", { name: "Autonomous Discovery" }).click();
    await page
      .getByLabel("Province", { exact: true })
      .selectOption({ label: "Gandaki Pradesh" });
    await page.getByLabel("All districts").selectOption({ label: "Kaski" });
    await page
      .getByLabel("All municipalities")
      .selectOption({ label: "Pokhara" });
    if (await page.locator('option[value="osm-nepal"]').count())
      throw Error("Unexpected live provider");
    await click("Search Hotels");
    await page.getByText(/26 properties/).waitFor();
    const selected = await page.locator("tbody tr b").first().innerText();
    await page
      .getByRole("checkbox", { name: /Review Demo/ })
      .first()
      .check();
    await click("Next");
    await page.getByText(/page 2 of 3/).waitFor();
    await click("Import reviewed (1)");
    await page.getByText(/reviewed listings imported/).waitFor();
    await page.getByPlaceholder("Search results").fill("Demo Hotel 1");
    await page.getByText(/4 properties/).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    if (await page.evaluate(() => document.body.scrollWidth > innerWidth))
      throw Error("mobile overflow");
    await page.getByPlaceholder("Or custom location").fill("Test Valley");
    if (await page.locator('option[value="osm-nepal"]').count())
      throw Error("Unexpected live provider");
    await click("Search Hotels");
    await click("Cancel");
    await page.getByText(/CANCELLED/).waitFor();
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("link", { name: "Lead Management" }).click();
    await page.getByText(selected).first().waitFor();
    await click("Campaign drafts & consent");
    await page.getByText(selected).first().waitFor();
    await click("Sign out");
    await page.getByPlaceholder("Password").waitFor();
    console.log("Chrome Phase 2 workflow passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
