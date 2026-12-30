/**
 * Undo and Redo load the page again, and until it is ready the editor takes no Save. Does something that loads it
 * again, and waits for the new page: asking only whether the editor is ready can find the old page, still ready.
 */
export const reloaded = async (page, act, ready) => {
  await page.evaluate(() => { document.querySelector('iframe[name=ed-canvas]').contentWindow.edBefore = true; });
  await act();
  await page.waitForFunction(() => { const w = document.querySelector('iframe[name=ed-canvas]')?.contentWindow; return w && !w.edBefore && w.document.readyState === 'complete' && w.document.documentElement.classList.contains('ed-on'); }, null, { timeout: 20000 });
  await ready();
};
