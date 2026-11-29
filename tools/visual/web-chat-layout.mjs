import assert from 'node:assert/strict';

export async function openWorkflows(page) {
  const drawer = page.locator('#workflow-drawer');
  if (await drawer.isHidden()) await page.locator('#workflow-toggle').click();
  await drawer.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#workflow-toggle').getAttribute('aria-expanded') === 'true');
}

export async function closeWorkflows(page) {
  const drawer = page.locator('#workflow-drawer');
  if (await drawer.isVisible()) await page.locator('#workflow-close').click();
  await drawer.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('#workflow-toggle').getAttribute('aria-expanded') === 'false');
}

export async function verifyClosedChatLayout(page) {
  const toggle = page.locator('#workflow-toggle');
  await toggle.waitFor({ state: 'visible' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(await page.locator('#workflow-drawer').isHidden(), 'Chat opens with the Workflows drawer closed');
  assert.ok(await page.locator('#jump-to-latest').isHidden(), 'An empty or current conversation has no jump control');
  await page.waitForFunction(() => {
    const conversation = document.querySelector('#conversation').getBoundingClientRect();
    const composer = document.querySelector('#composer').getBoundingClientRect();
    const status = document.createRange();
    status.selectNodeContents(document.querySelector('#status'));
    return document.documentElement.scrollWidth <= innerWidth && conversation.height > 0 &&
      conversation.bottom <= composer.bottom && composer.height > 0 && composer.bottom <= innerHeight + 1 &&
      status.getClientRects().length === 1;
  });
}
