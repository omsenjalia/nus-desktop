'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDesktopIndexer } = require('./desktop-indexer');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nus-desktop-rag-'));
}

test('DesktopIndexer indexes project files, skips excluded dirs and secret/binary files, and ranks search hits', () => {
  const root = makeTempDir();
  try {
    fs.mkdirSync(path.join(root, 'nse-tracker'));
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'objects'), { recursive: true });

    fs.writeFileSync(
      path.join(root, 'nse-tracker', 'README.md'),
      '# NSE Portfolio Tracker\n\nTracks Indian equity holdings like TCS, INFY, and HDFCBANK with daily P&L.\n'
    );
    fs.writeFileSync(
      path.join(root, 'nse-tracker', 'portfolio.js'),
      'function fetchNseQuotes(symbols) { return symbols.map(s => ({ symbol: s, exchange: "NSE" })); }\n'
    );
    fs.writeFileSync(
      path.join(root, 'notes.txt'),
      'Grocery list: milk, coffee, bananas.\n'
    );
    // Excluded directories
    fs.writeFileSync(
      path.join(root, 'node_modules', 'pkg', 'index.js'),
      'const NSE_SECRET = "should not be indexed";\n'
    );
    fs.writeFileSync(
      path.join(root, '.git', 'HEAD'),
      'ref: refs/heads/main\n'
    );
    // Secret files
    fs.writeFileSync(path.join(root, '.env'), 'OPENAI_API_KEY=sk-secret-12345\n');
    fs.writeFileSync(path.join(root, '.env.local'), 'BROKER_SECRET=topsecret\n');
    fs.writeFileSync(path.join(root, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n');
    fs.writeFileSync(path.join(root, 'my-secret-notes.md'), 'password123\n');
    // Binary file disguised with .txt
    fs.writeFileSync(path.join(root, 'binary.txt'), Buffer.from([0x00, 0x01, 0x02, 0x41]));

    const indexer = createDesktopIndexer({ roots: [root] });
    const summary = indexer.indexAll();

    assert.equal(summary.files, 3);
    assert.ok(summary.chunks >= 3);
    assert.ok(summary.indexedAt);

    const hits = indexer.search('NSE Indian equity portfolio', { limit: 5 });
    assert.ok(hits.length >= 1);
    assert.ok(hits[0].relPath.includes('nse-tracker'));
    assert.ok(!hits.some((h) => h.relPath.includes('node_modules')));
    assert.ok(!hits.some((h) => h.relPath.includes('.git')));
    assert.ok(!hits.some((h) => h.relPath.includes('.env')));
    assert.ok(!hits.some((h) => h.relPath.includes('secret')));

    const secretHits = indexer.search('OPENAI_API_KEY sk-secret-12345');
    assert.equal(secretHits.length, 0);

    const block = indexer.formatContextBlock(hits);
    assert.ok(block.includes('BEGIN DESKTOP RAG CONTEXT'));
    assert.ok(block.includes('nse-tracker'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DesktopIndexer stats and empty/missing roots behave safely', () => {
  const missing = path.join(os.tmpdir(), 'does-not-exist-rag-root-xyz');
  const indexer = createDesktopIndexer({ roots: [missing] });
  const summary = indexer.indexAll();
  assert.equal(summary.files, 0);
  assert.equal(summary.chunks, 0);
  assert.deepEqual(indexer.search('anything'), []);
  assert.equal(indexer.formatContextBlock([]), '');
  const st = indexer.stats();
  assert.equal(st.files, 0);
  assert.equal(st.watching, false);
});
