// A server name is chosen by its owner, so the public page must not trust it.
// This is the regression check for the title and description sink in page().
import test from 'node:test';
import assert from 'node:assert/strict';
import { page } from '../../server/pages.mjs';

test('a hostile server name cannot break the title or a meta tag', () => {
  const html = page({
    title: '</title><svg onload=alert(1)>',
    description: '"><script>alert(1)</script>',
    path: '/servers/abc',
    body: '<p>hello</p>',
  });
  assert.equal(html.includes('</title><svg'), false);
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('&lt;/title&gt;&lt;svg'), true);
  assert.equal(html.includes('&quot;&gt;&lt;script&gt;'), true);
});

test('an ampersand is escaped once, not twice', () => {
  const html = page({
    title: 'Tom & Jerry',
    description: 'a & b',
    path: '/servers/abc',
    body: '',
  });
  assert.equal(html.includes('Tom &amp; Jerry'), true);
  assert.equal(html.includes('&amp;amp;'), false);
});
