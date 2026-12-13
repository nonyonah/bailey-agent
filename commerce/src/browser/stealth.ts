/**
 * A browser that does not announce itself as a robot.
 *
 * Plenty of shops refuse an automated browser outright — Konga served an empty
 * page to a plain headless Chromium, no title and no price — and the browser tier
 * is worthless if it cannot see the page a person would see. These are the
 * changes that matter in practice: launch the real Chrome rather than the bundled
 * build, keep the automation switches out of the command line, and remove the
 * handful of properties the cheapest detectors read.
 *
 * It is not a cloak. A site that runs a serious bot check will still win, which is
 * why a managed browser with a real profile is the next step rather than a
 * substitute for this.
 */
import type { Browser } from 'playwright';
import { chromium } from 'playwright';

/** Run before any page script, so what a site reads is what it expects. */
export const STEALTH_INIT = `
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  Object.defineProperty(navigator, 'languages', { get: () => ['en-NG', 'en-GB', 'en'] });
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  if (!window.chrome) {
    // @ts-ignore - a page expects this object to exist in a real Chrome.
    window.chrome = { runtime: {}, app: { isInstalled: false } };
  }
`;

export interface StealthLaunch {
  /** Use an installed Chrome rather than the bundled Chromium, when there is one. */
  readonly channel?: 'chrome' | 'chromium';
  readonly headless?: boolean;
}

/**
 * Launch with the switches a detector would notice removed: `--enable-automation`
 * and the `AutomationControlled` flag Playwright adds on its own.
 */
export async function launchStealth(options: StealthLaunch = {}): Promise<Browser> {
  return chromium.launch({
    headless: options.headless ?? true,
    ...(options.channel ? { channel: options.channel } : {}),
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,BackForwardCache',
    ],
  });
}
