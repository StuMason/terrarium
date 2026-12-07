// Eyes: lets an agent see the world as a picture. One headless browser runs the
// same viewer the audience sees, renders a single frame on demand, and shuts
// down again after a few idle minutes.
let browser = null, page = null, idle = null, chain = Promise.resolve();

export async function close() {
  const b = browser;
  browser = page = null;
  if (b) await b.close().catch(() => {});
}
async function ensure(port) {
  if (page) return;
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] });
  page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  await page.goto(`http://127.0.0.1:${port}/?eyes=1`);
  await page.waitForFunction('window.__ready === true', null, { timeout: 60000 });
}
export function view(port, from, at, night) {
  const run = async () => {
    try {
      await ensure(port);
      clearTimeout(idle);
      idle = setTimeout(close, 300000);
      await page.evaluate(([f, a, n]) => window.__shot(f, a, n), [from, at, night]);
      return await page.screenshot({ type: 'jpeg', quality: 74 });
    } catch (e) { await close(); throw e; }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}
