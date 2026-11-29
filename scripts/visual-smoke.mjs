import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Visual QA for the public site ("The Marked Page", docs/design-direction.md): hero, Marking Desk answer sheet,
// year cards, joining steps, teacher band, RTL, dark mode and horizontal overflow across the viewport matrix.
const entry = process.env.ZIAD_PLAYWRIGHT_ENTRY;
if (!entry) throw new Error("Set ZIAD_PLAYWRIGHT_ENTRY to Playwright's index.mjs.");
const { chromium } = await import(pathToFileURL(entry).href);
const origin = process.env.ZIAD_VISUAL_ORIGIN ?? "http://localhost:8088";
const output = resolve(".artifacts", "editorial-qa");
const mistakes = JSON.parse(await readFile(new URL("../apps/web/lib/mistakes.json", import.meta.url), "utf8"));
assert(mistakes.length >= 3, "The marking desk has several real exam mistakes.");
for (const item of mistakes) {
  assert([1, 2, 3].includes(item.year) && item.wrong && item.right && item.rule?.en && item.rule?.ar, "Every mistake has year, wrong, right and a bilingual rule.");
}
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.ZIAD_CHROME_PATH || undefined });

const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
const background = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

try {
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 920 }, colorScheme: "light" });
  const issues = [];
  desktop.on("pageerror", (error) => issues.push(error.message));
  await desktop.goto(`${origin}/en`);
  await desktop.evaluate(() => document.fonts.ready);

  // Hero: one headline whose last word carries the highlighter swipe, and the two calls to action.
  const headline = desktop.locator("h1.hero-title");
  assert.equal(await headline.count(), 1, "The home page has exactly one hero headline.");
  assert((await headline.innerText()).trim().length > 3, "The hero headline has text.");
  assert.equal(await headline.locator(".swipe").count(), 1, "The last word of the headline is highlighted.");
  await desktop.getByRole("link", { name: /Find your course/ }).first().waitFor();
  assert.equal(await desktop.locator(".teacher-chip img").count(), 1, "The hero shows the teacher chip.");
  const nav = desktop.getByRole("navigation", { name: "Main navigation" });
  await nav.getByRole("link", { name: "Courses", exact: true }).waitFor();
  await nav.getByRole("link", { name: "The teacher", exact: true }).waitFor();
  await desktop.locator(".site-header").getByRole("link", { name: "Student area", exact: true }).waitFor();

  // Marking Desk: an answer sheet with the wrong words struck, the correction written above and a one-line rule.
  const sheet = desktop.locator(".desk .sheet");
  await sheet.waitFor();
  assert.equal(await sheet.getAttribute("role"), "group");
  assert.match(await sheet.locator(".sheet-head").innerText(), /Name:[\s\S]*Class:/);
  const sentence = sheet.locator(".desk-sentence");
  const wrong = sentence.locator("del.wrong");
  const right = sentence.locator("ins.right");
  assert((await wrong.innerText()).trim().length > 0, "The wrong words are shown.");
  assert((await right.innerText()).trim().length > 0, "The correction is shown.");
  assert.equal(await wrong.locator("svg.strike").count(), 1, "The wrong words carry a red pen strike.");
  assert.equal(await sheet.locator(".desk-rule .rule-label").innerText(), "Rule");
  assert((await sheet.locator(".rule-text").innerText()).replace("Rule", "").trim().length > 10, "A rule explains the correction.");
  assert.equal(await sheet.locator(".desk-sentence").getAttribute("lang"), "en", "The exam sentence is marked as English.");
  assert.equal(await sheet.locator("bdi").first().getAttribute("dir"), "ltr", "The sentence stays left to right.");
  const counter = sheet.locator(".desk-count bdi");
  assert.match(await counter.innerText(), new RegExp(`^1/${mistakes.length}$`));
  await sheet.getByRole("button", { name: "Pause automatic changes" }).click();
  assert.equal(await sheet.getByRole("button", { name: "Resume automatic changes" }).getAttribute("aria-pressed"), "true");
  const firstCorrection = await right.innerText();
  await sheet.getByRole("button", { name: /Next mistake/ }).click();
  await desktop.waitForFunction((count) => document.querySelector(".desk-count bdi")?.textContent === `2/${count}`, mistakes.length);
  assert.notEqual(await sheet.locator("ins.right").innerText(), firstCorrection, "Next mistake shows a different correction.");
  await sheet.screenshot({ path: resolve(output, "en-marking-desk.png"), animations: "disabled" });

  // Year cards, each with a bilingual title, topics, a price and a link to its course page.
  const cards = desktop.locator("#courses .year-card");
  assert.equal(await cards.count(), 3, "Three year cards.");
  for (const [index, card] of (await cards.all()).entries()) {
    assert.equal(await card.getAttribute("href"), `/en/courses/${index + 1}`);
    assert.equal(await card.locator(".year-mark").count(), 1, "A circled year numeral.");
    assert((await card.locator("h3").innerText()).trim().length > 0);
    assert((await card.locator(".tick-list li").count()) >= 1, "Topics are listed.");
    assert.match(await card.locator(".price").innerText(), /\d/, "The card shows a price.");
    assert.match(await card.locator(".price small").innerText(), /30 days/);
  }

  // Joining steps.
  const steps = desktop.locator("ol.steps .step-card");
  assert.equal(await steps.count(), 4, "Four joining steps.");
  assert.deepEqual(await steps.locator(".step-num").allTextContents(), ["1", "2", "3", "4"]);
  assert.match(await steps.nth(1).innerText(), /receipt/i);

  // Teacher band with the portrait.
  const band = desktop.locator(".teacher-band");
  await band.scrollIntoViewIfNeeded();
  const portrait = band.locator(".teacher-band-photo img");
  assert.match(decodeURIComponent(await portrait.getAttribute("src")), /teacher-salem\.jpg/);
  assert.equal(await portrait.evaluate((image) => image.decode().then(() => image.naturalWidth > 0)), true, "The portrait decodes.");
  assert((await band.locator("h2").innerText()).trim().length > 0, "The teacher is named.");
  assert.equal(await band.getByRole("link", { name: /Read the full profile/ }).getAttribute("href"), "/en/about");
  assert(await fits(desktop), "The English home page fits the desktop viewport.");
  await desktop.screenshot({ path: resolve(output, "en-desktop.png"), fullPage: true, animations: "disabled" });

  // Dark mode: the header toggle sets data-theme, changes the page colour and survives a reload.
  const lightBackground = await background(desktop);
  assert.equal(await desktop.locator("html").getAttribute("data-theme"), null, "No theme is forced before the first click.");
  const toggle = desktop.getByRole("button", { name: "Toggle dark mode" });
  await toggle.click();
  assert.equal(await desktop.locator("html").getAttribute("data-theme"), "dark");
  assert.notEqual(await background(desktop), lightBackground, "Dark mode changes the page background.");
  await desktop.screenshot({ path: resolve(output, "en-dark.png"), fullPage: true, animations: "disabled" });
  await desktop.reload();
  assert.equal(await desktop.locator("html").getAttribute("data-theme"), "dark", "The choice is remembered.");
  await desktop.getByRole("button", { name: "Toggle dark mode" }).click();
  assert.equal(await desktop.locator("html").getAttribute("data-theme"), "light");
  assert.equal(await background(desktop), lightBackground, "Light mode restores the original background.");

  // Navigation between the public pages.
  await cards.nth(1).click();
  await desktop.waitForURL("**/en/courses/2");
  await desktop.getByRole("heading", { name: /Second Secondary/ }).waitFor();
  await desktop.screenshot({ path: resolve(output, "en-course.png"), fullPage: true, animations: "disabled" });
  await desktop.getByRole("link", { name: "All courses" }).click();
  await desktop.waitForURL("**/en/courses");
  assert.equal(await desktop.locator(".course-row").count(), 3, "The course index lists three years.");
  await desktop.screenshot({ path: resolve(output, "en-courses.png"), fullPage: true, animations: "disabled" });
  await desktop.getByRole("link", { name: "The teacher", exact: true }).click();
  await desktop.waitForURL("**/en/about");
  await desktop.locator("h1 .swipe").waitFor();
  assert.equal(await desktop.locator(".about-photo img").evaluate((image) => image.decode().then(() => image.naturalWidth > 0)), true);
  await desktop.screenshot({ path: resolve(output, "en-about.png"), fullPage: true, animations: "disabled" });
  await desktop.getByRole("link", { name: "Explore the courses" }).click();
  await desktop.waitForURL("**/en/courses");
  await desktop.getByRole("link", { name: "The English Room" }).first().click();
  await desktop.waitForURL("**/en");
  assert.deepEqual(issues, [], "No unhandled browser errors.");
  console.log("PASS hero headline, Marking Desk sheet, year cards with prices, joining steps, teacher band, dark mode and page navigation");

  // Arabic phone: RTL, a sentence that stays left to right, reduced motion (no timer, no pause button) and its own dark toggle.
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    locale: "ar-EG", reducedMotion: "reduce",
  });
  await mobile.goto(`${origin}/ar`);
  assert.equal(await mobile.locator("html").getAttribute("dir"), "rtl");
  assert.equal(await mobile.locator("html").getAttribute("lang"), "ar");
  assert.equal(await mobile.locator(".desk-sentence").getAttribute("lang"), "en", "The English exam sentence keeps its language.");
  assert.equal(await mobile.locator(".desk-pause").count(), 0, "Reduced motion removes the automatic rotation controls.");
  assert.match(await mobile.locator(".desk-rule .rule-label").innerText(), /القاعدة/);
  assert.deepEqual(await mobile.locator(".step-num").allTextContents(), ["١", "٢", "٣", "٤"]);
  assert.equal(await mobile.locator(".year-card").count(), 3);
  await mobile.evaluate(() => document.fonts.ready);
  await mobile.screenshot({ path: resolve(output, "ar-mobile.png"), fullPage: true, animations: "disabled" });
  const before = await mobile.locator("ins.right").innerText();
  await mobile.getByRole("button", { name: /الغلطة التالية/ }).tap();
  await mobile.waitForFunction((text) => document.querySelector("ins.right")?.textContent !== text, before);
  await mobile.locator(".year-card").first().tap();
  await mobile.waitForURL("**/ar/courses/1");
  assert(await fits(mobile), "Arabic course details fit the phone.");
  await mobile.close();

  const arabic = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "ar-EG" });
  await arabic.goto(`${origin}/ar`);
  const arabicLight = await background(arabic);
  await arabic.getByRole("button", { name: "تبديل الوضع الليلي" }).click();
  assert.equal(await arabic.locator("html").getAttribute("data-theme"), "dark");
  assert.notEqual(await background(arabic), arabicLight);
  assert.equal(await arabic.locator("html").getAttribute("dir"), "rtl", "Dark mode keeps the right to left layout.");
  await arabic.close();
  console.log("PASS Arabic RTL phone, English exam sentence semantics, reduced motion, touch navigation and the Arabic dark toggle");

  const layouts = [
    [320, 720, "en"], [390, 844, "ar"], [768, 1024, "en"], [820, 1180, "ar"],
    [1024, 768, "en"], [1366, 1024, "ar"], [1920, 1080, "en"],
  ];
  for (const [width, height, language] of layouts) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width <= 1366, reducedMotion: "reduce" });
    const label = `${language} at ${width}×${height}`;
    await page.goto(`${origin}/${language}`);
    await page.evaluate(() => document.fonts.ready);
    assert(await fits(page), `Homepage fits ${label}.`);
    const geometry = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const rtl = document.documentElement.dir === "rtl";
      const sheet = box(".desk .sheet");
      const overflowing = [...document.querySelectorAll("h1, h2, h3, .desk-sentence, .rule-text, .price")]
        .filter((element) => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible").length;
      return {
        rtl, overflowing,
        sheetInside: sheet.left >= -1 && sheet.right <= innerWidth + 1,
        cards: [...document.querySelectorAll(".year-card")].map((card) => {
          const rect = card.getBoundingClientRect();
          return rect.left >= -1 && rect.right <= innerWidth + 1 && rect.width > 200;
        }),
        steps: document.querySelectorAll(".step-card").length,
      };
    });
    assert.equal(geometry.rtl, language === "ar", `Direction matches the language at ${label}.`);
    assert(geometry.sheetInside, `The answer sheet stays inside the viewport at ${label}.`);
    assert.deepEqual(geometry.cards, [true, true, true], `Year cards stay inside the viewport at ${label}.`);
    assert.equal(geometry.steps, 4);
    assert.equal(geometry.overflowing, 0, `No clipped headings, sentences or prices at ${label}.`);
    assert.equal(await page.locator(".teacher-band .teacher-band-photo img").count(), 1);
    if (width <= 740) {
      assert(await page.locator(".mobile-bar").isVisible(), `The quick action bar shows on small screens at ${label}.`);
    }
    if ([320, 768, 1024].includes(width)) {
      await page.screenshot({ path: resolve(output, `${language}-${width}.png`), fullPage: true, animations: "disabled" });
    }
    await page.goto(`${origin}/${language}/about`);
    assert(await fits(page), `Teacher profile fits ${label}.`);
    await page.goto(`${origin}/${language}/courses`);
    assert(await fits(page), `Course index fits ${label}.`);
    await page.close();
  }
  console.log("PASS marked-page layout, answer sheet, cards and steps stay inside seven phone, tablet and desktop viewports");
} finally {
  await browser.close();
}
