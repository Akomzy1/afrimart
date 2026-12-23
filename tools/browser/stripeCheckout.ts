import { chromium, type Frame } from "playwright-core";
import { setTimeout as wait } from "node:timers/promises";

function stripeForm(frame: Frame) {
  const url = new URL(frame.url());
  return url.origin === "https://js.stripe.com" || url.origin === "https://checkout.stripe.com";
}

// Stripe hosts the card controls in a separate frame on some Checkout pages.
// Match the active test session before interacting, and never log its URL.
export async function payTestCheckout(url: string, requestId: string, sessionId: string, instantFunds = false) {
  const hosted = new URL(url);
  if (hosted.origin !== "https://checkout.stripe.com" || !/^cs_test_[a-zA-Z0-9]+$/.test(sessionId) ||
      !hosted.pathname.endsWith("/" + sessionId)) throw new Error("Expected a Stripe-hosted test session");
  const browser = await chromium.launch({ channel: "chrome", headless: true, timeout: 180000 });
  const page = await browser.newPage({ locale: "en-US" });
  page.setDefaultTimeout(60000);
  let step = "navigation";
  let form: Frame | undefined;
  try {
    await page.goto(url, { waitUntil: "commit", timeout: 120000 });
    step = "card form";
    const deadline = Date.now() + 150000;
    while (!form && Date.now() < deadline) {
      for (const frame of page.frames()) {
        if (!frame.url().startsWith("https://") || !stripeForm(frame)) continue;
        const card = frame.getByText("Card", { exact: true }).first();
        if (await card.isVisible() || await frame.locator('input[autocomplete="cc-number"]').first().isVisible()) {
          form = frame;
          break;
        }
      }
      if (!form) await wait(1000);
    }
    if (!form || !stripeForm(form) || new URL(page.url()).origin !== hosted.origin ||
        new URL(page.url()).pathname !== hosted.pathname) throw new Error("Test session not found");
    const number = form.locator('input[autocomplete="cc-number"]').first();
    if (!await number.isVisible()) await form.getByText("Card", { exact: true }).first().click();
    await number.waitFor({ state: "visible" });
    step = "email";
    await form.locator('input[name=email]').first().fill("afrimart-sandbox@example.com");
    step = "test card";
    const expiry = form.locator('input[autocomplete="cc-exp"]').first();
    const cvc = form.locator('input[autocomplete="cc-csc"]').first();
    const name = form.locator('input[autocomplete="cc-name"]').first();
    // Stripe's instant-availability test card funds split-order transfers.
    await number.pressSequentially(instantFunds ? "4000000000000077" : "4242424242424242", { delay: 60 });
    await expiry.pressSequentially("1239", { delay: 80 });
    await cvc.pressSequentially("123", { delay: 80 });
    await name.fill("AfriMart Sandbox");
    step = "billing address";
    await form.locator("select[name=country]").first().selectOption("US");
    await form.locator('input[autocomplete*="postal-code"], input[name="postalCode"], input[placeholder="ZIP"]').first().fill("78701");
    await name.focus();
    await wait(1500);
    if ((await number.inputValue()).replace(/\D/g, "").length !== 16 ||
        (await expiry.inputValue()).replace(/\D/g, "").length < 4 ||
        (await cvc.inputValue()).length !== 3) throw new Error("Test card incomplete");
    step = "payment submission";
    const pay = form.getByRole("button", { name: /^Pay$/i }).first();
    await pay.waitFor({ state: "visible" });
    if (!stripeForm(form) || new URL(page.url()).pathname !== hosted.pathname) throw new Error("Unexpected checkout");
    const redirect = page.waitForRequest(req => {
      if (!req.isNavigationRequest()) return false;
      const target = new URL(req.url());
      return target.origin === "http://localhost:3000" && target.pathname === "/checkout" &&
        target.searchParams.get("attempt") === requestId;
    }, { timeout: 120000 });
    console.log("Submitting Stripe sandbox card.");
    await Promise.all([redirect, pay.click({ noWaitAfter: true }).then(() => console.log("Pay clicked."))]);
    console.log("Stripe redirected to the matching AfriMart checkout.");
  } catch {
    const invalid = await form?.locator('input[aria-invalid="true"]').evaluateAll(fields =>
      fields.map(el => el.getAttribute("autocomplete"))).catch(() => []);
    const warnings = await form?.locator('[role="alert"], [aria-live], [class*="Error"]').allTextContents()
      .then(values => values.map(text => text.trim().replace(/[0-9]+/g, "#").replace(/\S+@\S+/g, "[email]"))
        .filter(value => value && value.length < 160).slice(0, 6)).catch(() => []);
    const challenge = await page.locator('iframe[title*="challenge" i]').first().isVisible().catch(() => false);
    console.warn("Hosted test checkout stopped at", step, { invalid, warnings, challenge });
    if (process.env.CHECKOUT_DIAGNOSTICS === "yes" && new URL(page.url()).origin === hosted.origin) {
      await page.screenshot({ path: "../../tmp/stripe-qa/checkout-result.png",
        mask: page.frames().map(frame => frame.locator("input")), timeout: 30000 }).catch(() => {});
    }
    throw new Error("Unable to confirm the Stripe return page");
  } finally {
    await browser.close();
  }
}
