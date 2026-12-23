// E2E chromium check of the shell's phone layout (app.jsx → setViewport, PhoneBar; base.css → .shell-phone-bar): under 640 every route lays
// out at the device width, the sidebar gives way to one line holding the menu and the page's name, and no route scrolls sideways.
// At 1280 and wider the sidebar stays and the line is not drawn. The Queue page's own phone frame → test/queue.phone.e2e.test.ts
//
// Runner: npx tsx --test test/app-shell.phone.e2e.test.ts
// Prereqs (unmet → RED, no skip guard): `npm run build:jsx`, installed chromium. No network: the shell's scripts and fonts are repository copies.
// Harness: test/lib/queue-render-harness.ts.

import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";

import { type Page } from "playwright";

import { closeHarness, type Harness, MIN_WINDOW, openHarness, openShellPage, READY_TIMEOUT_MS, type Viewport } from "./lib/queue-render-harness.js";

const PHONE: Viewport = { width: 360, height: 740, isMobile: true };
const WIDE_WINDOW: Viewport = { width: 1440, height: 900 };
const SIDEBAR = 'aside[aria-label="Sidebar"]';
const MENU_BUTTON = { name: "Open the menu" };
const MENU = { name: "Atrium Monitor" };
const PHONE_BAR = ".shell-phone-bar";

function waitForRoute(page: Page, label: string): Promise<void> {
  return page.locator(`${SIDEBAR} .nav-item[aria-current="page"][title="${label}"]`).waitFor({ state: "attached", timeout: READY_TIMEOUT_MS });
}

// no busy region left in the screen → its first reads have rendered
async function waitForRouteRead(page: Page, label: string): Promise<void> {
  await waitForRoute(page, label);
  await page.locator('#main-content [aria-busy="true"]').first().waitFor({ state: "detached", timeout: READY_TIMEOUT_MS });
}

async function openRoute(harness: Harness, viewport: Viewport, hash: string, label: string): Promise<Page> {
  const page = await openShellPage(harness, viewport, hash);
  await waitForRouteRead(page, label);
  return page;
}

async function pickFromMenu(page: Page, label: string): Promise<void> {
  await page.getByRole("button", MENU_BUTTON).tap();
  await page.getByRole("dialog", MENU).locator(`.nav-item[title="${label}"]`).tap();
  await waitForRouteRead(page, label);
}

// two frames after the route settles → the layout the route drew, and how far past the screen's edge its widest box reaches
function getFit(page: Page): Promise<{ layout: number; scale: number; scrollWidth: number }> {
  return page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({
      layout: document.documentElement.clientWidth, scale: window.visualViewport!.scale, scrollWidth: document.documentElement.scrollWidth,
    })));
  }));
}

describe("the shell on a phone", () => {
  let harness: Harness;

  before(async () => {
    harness = await openHarness();
  });

  after(() => closeHarness(harness));

  test("the sidebar gives way to one line: a 44 by 44 menu button, then the page's name", async () => {
    const page = await openRoute(harness, PHONE, "dashboard", "Dashboard");
    const button = await page.getByRole("button", MENU_BUTTON).boundingBox();
    const shown = {
      sidebar: await page.locator(SIDEBAR).isVisible(),
      bar: await page.locator(PHONE_BAR).isVisible(),
      title: await page.locator(`${PHONE_BAR} .shell-phone-title`).textContent(),
      button: button && { width: Math.round(button.width), height: Math.round(button.height) },
    };
    await page.close();

    assert.deepEqual(shown, { sidebar: false, bar: true, title: "Dashboard", button: { width: 44, height: 44 } });
  });

  test("the menu lists the sidebar's items in order with the open page current, and a pick moves to that page", async () => {
    const page = await openRoute(harness, PHONE, "dashboard", "Dashboard");
    const sidebarItems = await page.locator(`${SIDEBAR} .nav-item`).evaluateAll((items) => items.map((item) => item.getAttribute("title")));
    await page.getByRole("button", MENU_BUTTON).tap();
    const menu = page.getByRole("dialog", MENU);
    const menuItems = await menu.locator(".nav-item").evaluateAll((items) => items.map((item) => item.getAttribute("title")));
    const current = await menu.locator('.nav-item[aria-current="page"]').evaluateAll((items) => items.map((item) => item.getAttribute("title")));
    await menu.locator('.nav-item[title="Agents"]').tap();
    await waitForRouteRead(page, "Agents");
    const picked = { isMenuOpen: await menu.isVisible(), title: await page.locator(`${PHONE_BAR} .shell-phone-title`).textContent() };
    await page.close();

    assert.deepEqual({ menuItems, current, picked }, { menuItems: sidebarItems, current: ["Dashboard"], picked: { isMenuOpen: false, title: "Agents" } });
  });

  test("every route but Queue lays out at the phone's width, unscaled, with nothing past the screen's edge", async () => {
    const page = await openRoute(harness, PHONE, "dashboard", "Dashboard");
    const labels = (await page.locator(`${SIDEBAR} .nav-item`).evaluateAll((items) => items.map((item) => item.getAttribute("title") ?? ""))).filter((label) => label !== "Queue");
    const fitByRoute: Record<string, { layout: number; scale: number; isInside: boolean }> = {};
    for (const label of labels) {
      await pickFromMenu(page, label);
      const fit = await getFit(page);
      fitByRoute[label] = { layout: fit.layout, scale: fit.scale, isInside: fit.scrollWidth <= fit.layout };
    }
    await page.close();

    assert.deepEqual(fitByRoute, Object.fromEntries(labels.map((label) => [label, { layout: PHONE.width, scale: 1, isInside: true }])));
  });

  test("the Queue page draws its own menu, so the shell's line is not drawn there", async () => {
    const page = await openShellPage(harness, PHONE, "queue");
    await waitForRoute(page, "Queue");
    const isBarShown = await page.locator(PHONE_BAR).isVisible();
    await page.close();

    assert.equal(isBarShown, false);
  });

  for (const viewport of [MIN_WINDOW, WIDE_WINDOW]) {
    test(`at ${viewport.width} the sidebar stays and the phone's line is not drawn`, async () => {
      const page = await openRoute(harness, viewport, "dashboard", "Dashboard");
      const shown = { sidebar: await page.locator(SIDEBAR).isVisible(), bar: await page.locator(PHONE_BAR).isVisible() };
      await page.close();

      assert.deepEqual(shown, { sidebar: true, bar: false });
    });
  }
});
