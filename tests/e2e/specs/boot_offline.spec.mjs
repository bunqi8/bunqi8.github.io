import assert from 'node:assert/strict';

export const suite = 'boot';

export const cases = [
  {
    name: 'shell_and_chart_engine_reachable',
    async run({ page, origin }) {
      await page.goto(`${origin}/index.html`, { waitUntil: 'domcontentloaded' });
      const res = await page.evaluate(async () => {
        const urls = ['/index.html', '/chart_engine/core.standalone.js', '/__mock/health'];
        const statuses = [];
        for (const u of urls) {
          const r = await fetch(u);
          statuses.push({ url: u, ok: r.ok, status: r.status });
        }
        return statuses;
      });
      for (const s of res) {
        assert.equal(s.ok, true, `Expected 200 for ${s.url}, got ${s.status}`);
      }
    },
  },
  {
    name: 'offline_external_github_hf_stubbed',
    async run({ page, origin, offline }) {
      if (!offline) return;
      await page.goto(`${origin}/index.html`, { waitUntil: 'domcontentloaded' });
      const out = await page.evaluate(async () => {
        try {
          const r = await fetch('https://api.github.com/rate_limit');
          return await r.json();
        } catch (err) {
          return { aborted: true, message: String(err) };
        }
      });
      assert.equal(Boolean(out.offlineMock || out.aborted), true);
    },
  },
];
