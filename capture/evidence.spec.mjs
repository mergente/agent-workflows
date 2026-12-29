// Collects evidence for Design Review. It records what it finds and never judges:
// a problem in the prototype is a finding, not a failed test.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { test } from '@playwright/test';

const screens = JSON.parse(readFileSync(new URL('./screens.json', import.meta.url), 'utf8'));
const evidence = new URL('../evidence/', import.meta.url).pathname;

for (const screen of screens) {
  test(screen.name, async ({ page }, info) => {
    const dir = `${evidence}${info.project.name}`;
    mkdirSync(dir, { recursive: true });
    const found = { screen: screen.name, path: screen.path, browser: info.project.name, consoleErrors: [], notCaptured: [] };
    page.on('console', (m) => m.type() === 'error' && found.consoleErrors.push(m.text()));
    page.on('pageerror', (e) => found.consoleErrors.push(e.message));
    const record = async (name, work) => {
      try { found[name] = await work(); } catch (e) { found.notCaptured.push(`${name}: ${e.message.split('\n')[0]}`); }
    };

    await record('status', async () => (await page.goto(screen.path)).status());
    await record('screenshot', async () => {
      await page.screenshot({ path: `${dir}/${screen.name}.png`, fullPage: true });
      return `${info.project.name}/${screen.name}.png`;
    });
    await record('accessibility', async () => {
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      return violations.map((v) => ({ rule: v.id, impact: v.impact, help: v.help, elements: v.nodes.map((n) => n.target.join(' ')) }));
    });
    await record('keyboardOrder', async () => {
      const stops = [];
      for (let i = 0; i < 30; i += 1) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return null;
          return { tag: el.tagName.toLowerCase(), id: el.id, text: (el.getAttribute('aria-label') ?? el.innerText ?? '').trim().slice(0, 60) };
        });
        if (!stop) break;
        stops.push(stop);
      }
      return stops;
    });
    await record('smallScreen', async () => {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.screenshot({ path: `${dir}/${screen.name}-320.png`, fullPage: true });
      return page.evaluate(() => ({ width: innerWidth, contentWidth: document.documentElement.scrollWidth, scrollsSideways: document.documentElement.scrollWidth > innerWidth }));
    });
    writeFileSync(`${dir}/${screen.name}.json`, JSON.stringify(found, null, 2));
  });
}
