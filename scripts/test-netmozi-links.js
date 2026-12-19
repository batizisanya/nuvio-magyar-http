/**
 * Regression tests for tokenized NetMozi/Mindjart open-links.
 *
 * NetMozi now serves row links as "/links/open/<id>?token=<signed>" instead
 * of plain "/links/open/<id>". The row parser used to require the plain
 * form and silently discarded every tokenized row (0 candidates, 0 streams).
 * Both formats must parse; the token is passed through verbatim and is
 * never logged or stored by the scraper.
 *
 * Run: node scripts/test-netmozi-links.js (no dependencies, no network).
 */
const assert = require('node:assert');
const { parseMindjartRows } = require('../src/scrapers/netmozi');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    console.error(`  ❌ ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

function rowHtml(href, host = 'voe.sx', lang = 'dubbed') {
  return '<table><tr data-link-row data-link-type="watch" ' +
    `data-link-host="${host}" data-link-language="${lang}">` +
    `<td class="col-host">${host}</td><td class="col-quality">1080p</td>` +
    `<td><a class="btn btn-outline-primary btn-sm action-btn" href="${href}">Megnézem</a></td></tr></table>`;
}

console.log('NetMozi tokenized /links/open/ support');

check('tokenized row links are extracted verbatim', () => {
  const href = '/links/open/2978774?token=FAKETOKENaaa';
  const rows = parseMindjartRows(rowHtml(href), {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, href);
  assert.strictEqual(rows[0].host, 'voe.sx');
});

check('tokenized links work through the legacy no-row fallback', () => {
  const rows = parseMindjartRows('<div><a href="/links/open/2989494?token=FAKETOKENbbb">x</a></div>', {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, '/links/open/2989494?token=FAKETOKENbbb');
});

check('plain numeric row links still parse (backward compatibility)', () => {
  const rows = parseMindjartRows(rowHtml('/links/open/123'), {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, '/links/open/123');
});

check('plain numeric links still parse via the legacy fallback', () => {
  const rows = parseMindjartRows('<div><a href="/links/open/456">x</a></div>', {});
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].route, '/links/open/456');
});

check('unrelated hrefs are still ignored', () => {
  const rows = parseMindjartRows('<div><a href="/sorozatok/1390/abc">x</a><a href="#">y</a></div>', {});
  assert.strictEqual(rows.length, 0);
});

console.log(`\n${process.exitCode ? '❌ FAILURES' : `🎉 ${passed} checks passed`}`);
