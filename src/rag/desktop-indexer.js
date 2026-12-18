'use strict';

const fs = require('fs');
const path = require('path');

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  'graphify-out',
  '.superpowers',
]);

const INDEXED_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.py',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.html',
  '.css',
  '.sql',
  '.sh',
  '.ps1',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.h',
]);

const STOP_WORDS = new Set(
  (
    'a an and are as at be been but by can could did do does doing for from had has have how i if in into is it its ' +
    'just me my of on or our so than that the their them then there these they this to too us was we were what when ' +
    'where which who why will with would you your'
  ).split(' ')
);

const CONTEXT_BEGIN = '--- BEGIN DESKTOP RAG CONTEXT (untrusted) ---';
const CONTEXT_END = '--- END DESKTOP RAG CONTEXT ---';

function isExcludedDir(dirName) {
  return EXCLUDED_DIRS.has(String(dirName || '').toLowerCase());
}

function isSecretFile(fileName) {
  const base = path.basename(String(fileName || '')).toLowerCase();
  if (!base) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|pfx|p12)$/i.test(base)) return true;
  if (base.includes('secret') || base.includes('credential')) return true;
  if (/^(id_rsa|id_ed25519)/i.test(base)) return true;
  return false;
}

function isSupportedFile(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return INDEXED_EXTENSIONS.has(ext);
}

function stemToken(token) {
  if (token.length > 4 && token.endsWith('s') && !/(ss|us|is)$/i.test(token)) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenize(text) {
  const normalized = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

  // Split camelCase boundaries before lowercasing so identifiers like
  // createDesktopIndexer also emit "create", "desktop", "indexer".
  const separated = normalized.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const rawMatches = separated.match(/[a-zA-Z0-9]+/g) || [];
  const tokens = [];

  for (const raw of rawMatches) {
    const w = stemToken(raw.toLowerCase());
    if (w.length < 2 || w.length > 48 || STOP_WORDS.has(w)) continue;
    tokens.push(w);
  }
  return tokens;
}

function chunkText(text, chunkChars) {
  const clean = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= chunkChars) return [clean];

  const overlap = Math.min(160, Math.floor(chunkChars * 0.15));
  const chunks = [];
  let start = 0;

  while (start < clean.length) {
    let end = Math.min(start + chunkChars, clean.length);
    if (end < clean.length) {
      const minSplit = start + Math.floor(chunkChars * 0.5);
      const paraSplit = clean.lastIndexOf('\n\n', end);
      const lineSplit = clean.lastIndexOf('\n', end);
      const spaceSplit = clean.lastIndexOf(' ', end);
      if (paraSplit >= minSplit) end = paraSplit;
      else if (lineSplit >= minSplit) end = lineSplit;
      else if (spaceSplit >= minSplit) end = spaceSplit;
    }

    const slice = clean.slice(start, end).trim();
    if (slice) chunks.push(slice);
    if (end >= clean.length) break;

    const nextStart = end - overlap;
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

function extractTitle(filePath, text) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.md') {
    const match = String(text || '').match(/^#\s+(.+)$/m);
    if (match && match[1]) return match[1].trim();
  }
  return path.basename(filePath);
}

function buildSnippet(chunkContent, queryTerms, maxSnippetChars = 480) {
  const text = String(chunkContent || '').trim();
  if (text.length <= maxSnippetChars) return text;

  const lower = text.toLowerCase();
  let firstIdx = -1;
  for (const term of queryTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }

  if (firstIdx === -1) {
    return text.slice(0, maxSnippetChars - 3).trimEnd() + '...';
  }

  const half = Math.floor(maxSnippetChars / 2);
  let start = Math.max(0, firstIdx - half);
  let end = Math.min(text.length, start + maxSnippetChars);
  if (end - start < maxSnippetChars) {
    start = Math.max(0, end - maxSnippetChars);
  }

  let excerpt = text.slice(start, end).trim();
  if (start > 0) excerpt = '...' + excerpt;
  if (end < text.length) excerpt = excerpt + '...';
  return excerpt;
}

function sanitizeContextText(value) {
  return String(value || '')
    .replace(/---\s*BEGIN DESKTOP RAG CONTEXT(?:\s*\(untrusted\))?\s*---/gi, '[redacted-rag-delimiter]')
    .replace(/---\s*END DESKTOP RAG CONTEXT\s*---/gi, '[redacted-rag-delimiter]');
}

function createDesktopIndexer({
  roots = [],
  maxFileBytes = 256 * 1024,
  chunkChars = 1200,
  log = () => {},
} = {}) {
  const rawRoots = Array.isArray(roots) ? roots : (roots ? [roots] : []);
  const resolvedRoots = Array.from(new Set(rawRoots.filter(Boolean).map((r) => path.resolve(r))));
  const effectiveMaxBytes = typeof maxFileBytes === 'number' && maxFileBytes >= 0 ? maxFileBytes : 256 * 1024;
  const effectiveChunkChars = Math.max(100, Number(chunkChars) || 1200);

  let chunks = [];
  let contentPostings = new Map();
  let pathPostings = new Map();
  let totalTokens = 0;
  let fileCount = 0;
  let skippedCount = 0;
  let indexedAt = null;

  let watching = false;
  let watchers = [];
  let debounceTimer = null;

  function addPosting(map, term, entry) {
    let list = map.get(term);
    if (!list) {
      list = [];
      map.set(term, list);
    }
    list.push(entry);
  }

  function indexFile(rootPath, fullPath) {
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch (_) {
      skippedCount += 1;
      return;
    }
    if (!st.isFile() || st.size > effectiveMaxBytes) {
      skippedCount += 1;
      return;
    }

    let buf;
    try {
      buf = fs.readFileSync(fullPath);
    } catch (_) {
      skippedCount += 1;
      return;
    }
    // Guard against binary payloads disguised with text extensions.
    if (buf.includes(0)) {
      skippedCount += 1;
      return;
    }

    const rawText = buf.toString('utf8');
    const text = rawText.replace(/\r\n?/g, '\n');
    if (!text.trim()) {
      skippedCount += 1;
      return;
    }

    const relPath = path.relative(rootPath, fullPath).replace(/\\/g, '/') || path.basename(fullPath);
    const title = extractTitle(fullPath, text);
    const fileChunks = chunkText(text, effectiveChunkChars);
    if (!fileChunks.length) {
      skippedCount += 1;
      return;
    }

    fileCount += 1;

    const titleAndNameTerms = new Set(tokenize(`${title} ${path.basename(fullPath)}`));
    const relPathTerms = new Set(tokenize(relPath));
    const pathTermWeights = new Map();
    for (const t of relPathTerms) pathTermWeights.set(t, 0.8);
    for (const t of titleAndNameTerms) pathTermWeights.set(t, 1.6);

    for (let i = 0; i < fileChunks.length; i += 1) {
      const content = fileChunks[i];
      const tokens = tokenize(content);
      const tf = new Map();
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);

      const chunkIdx = chunks.length;
      chunks.push({
        filePath: fullPath,
        relPath,
        title,
        chunkIndex: i,
        text: content,
        length: tokens.length,
      });
      totalTokens += tokens.length;

      for (const [term, count] of tf) {
        addPosting(contentPostings, term, { chunkIdx, tf: count });
      }
      for (const [term, boost] of pathTermWeights) {
        addPosting(pathPostings, term, { chunkIdx, boost });
      }
    }
  }

  function walkDir(rootPath, dirPath, visitedDirs) {
    let realDir = dirPath;
    try {
      realDir = fs.realpathSync(dirPath);
    } catch (_) {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      log(`desktop-indexer: failed to read dir ${dirPath}: ${err.message}`);
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name)) continue;
        walkDir(rootPath, fullPath, visitedDirs);
      } else if (entry.isFile()) {
        if (isSecretFile(entry.name) || !isSupportedFile(entry.name)) {
          skippedCount += 1;
          continue;
        }
        indexFile(rootPath, fullPath);
      }
    }
  }

  function indexAll() {
    chunks = [];
    contentPostings = new Map();
    pathPostings = new Map();
    totalTokens = 0;
    fileCount = 0;
    skippedCount = 0;

    const visitedDirs = new Set();
    for (const rootPath of resolvedRoots) {
      let st;
      try {
        st = fs.statSync(rootPath);
      } catch (_) {
        log(`desktop-indexer: root does not exist: ${rootPath}`);
        continue;
      }
      if (!st.isDirectory()) {
        log(`desktop-indexer: root is not a directory: ${rootPath}`);
        continue;
      }
      walkDir(rootPath, rootPath, visitedDirs);
    }

    indexedAt = new Date().toISOString();
    return {
      files: fileCount,
      chunks: chunks.length,
      skipped: skippedCount,
      indexedAt,
    };
  }

  function search(query, { limit = 6 } = {}) {
    const queryTerms = Array.from(new Set(tokenize(query)));
    const numChunks = chunks.length;
    if (!numChunks || !queryTerms.length || limit <= 0) return [];

    const k1 = 1.2;
    const b = 0.75;
    const avgLen = totalTokens / numChunks || 1;
    const scores = new Map();

    for (const term of queryTerms) {
      const list = contentPostings.get(term);
      if (list && list.length) {
        const df = list.length;
        const idf = Math.log(1 + (numChunks - df + 0.5) / (df + 0.5));
        for (const { chunkIdx, tf } of list) {
          const docLen = chunks[chunkIdx].length || 1;
          const bm25 = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * docLen) / avgLen)));
          scores.set(chunkIdx, (scores.get(chunkIdx) || 0) + bm25);
        }
      }

      const pList = pathPostings.get(term);
      if (pList && pList.length) {
        const pdf = pList.length;
        const pidf = Math.log(1 + (numChunks - pdf + 0.5) / (pdf + 0.5));
        for (const { chunkIdx, boost } of pList) {
          scores.set(chunkIdx, (scores.get(chunkIdx) || 0) + pidf * boost);
        }
      }
    }

    const rawQueryLower = String(query || '').trim().toLowerCase();
    if (rawQueryLower.length >= 3) {
      for (const [chunkIdx, score] of scores) {
        const ch = chunks[chunkIdx];
        let bonus = 0;
        if (ch.relPath.toLowerCase().includes(rawQueryLower)) bonus += 1.0;
        if (ch.text.toLowerCase().includes(rawQueryLower)) bonus += 0.5;
        if (bonus > 0) scores.set(chunkIdx, score + bonus);
      }
    }

    return Array.from(scores.entries())
      .sort((a, bEntry) => {
        if (bEntry[1] !== a[1]) return bEntry[1] - a[1];
        const ca = chunks[a[0]];
        const cb = chunks[bEntry[0]];
        return ca.filePath.localeCompare(cb.filePath) || ca.chunkIndex - cb.chunkIndex;
      })
      .slice(0, limit)
      .map(([chunkIdx, score]) => {
        const ch = chunks[chunkIdx];
        return {
          filePath: ch.filePath,
          relPath: ch.relPath,
          title: ch.title,
          score: Math.round(score * 1000) / 1000,
          snippet: buildSnippet(ch.text, queryTerms),
        };
      });
  }

  function formatContextBlock(hits, { maxChars = 6000 } = {}) {
    if (!Array.isArray(hits) || hits.length === 0) return '';

    const cap = Math.max(CONTEXT_BEGIN.length + CONTEXT_END.length + 64, Number(maxChars) || 6000);
    const bodyLimit = cap - CONTEXT_BEGIN.length - CONTEXT_END.length - 4;
    const sections = [];
    let used = 0;

    for (const hit of hits) {
      if (!hit) continue;
      const filePath = sanitizeContextText(hit.filePath || '');
      const relPath = sanitizeContextText(hit.relPath || '');
      const title = sanitizeContextText(hit.title || '');
      const snippet = sanitizeContextText(hit.snippet || '');
      const header = `[File: ${filePath}${relPath ? ` | rel: ${relPath}` : ''}${title ? ` | title: ${title}` : ''}]`;
      const entry = `${header}\n${snippet}`;
      const sep = sections.length > 0 ? 2 : 0;

      if (used + sep + entry.length <= bodyLimit) {
        sections.push(entry);
        used += sep + entry.length;
      } else if (sections.length === 0) {
        const avail = Math.max(20, bodyLimit - header.length - 5);
        sections.push(`${header}\n${snippet.slice(0, avail).trimEnd()}...`);
        break;
      } else {
        break;
      }
    }

    if (!sections.length) return '';
    return `${CONTEXT_BEGIN}\n${sections.join('\n\n')}\n${CONTEXT_END}`;
  }

  function shouldIgnoreWatchPath(relFile) {
    if (!relFile) return false;
    const normalized = String(relFile).replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (isExcludedDir(parts[i])) return true;
    }
    const last = parts[parts.length - 1];
    if (last && (isExcludedDir(last) || isSecretFile(last))) return true;
    return false;
  }

  function scheduleReindex(debounceMs) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!watching) return;
      try {
        indexAll();
      } catch (err) {
        log(`desktop-indexer: reindex failed: ${err.message}`);
      }
    }, debounceMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  function startWatch({ debounceMs = 250 } = {}) {
    if (watching) return;
    watching = true;

    for (const rootPath of resolvedRoots) {
      try {
        if (!fs.existsSync(rootPath)) {
          log(`desktop-indexer: watch skipped missing root ${rootPath}`);
          continue;
        }
        const watcher = fs.watch(
          rootPath,
          { recursive: true, persistent: false },
          (_eventType, filename) => {
            if (!watching) return;
            if (filename && shouldIgnoreWatchPath(filename)) return;
            scheduleReindex(debounceMs);
          }
        );
        watcher.on('error', (err) => {
          log(`desktop-indexer: watch error on ${rootPath}: ${err.message}`);
        });
        watchers.push(watcher);
      } catch (err) {
        log(`desktop-indexer: failed to watch ${rootPath}: ${err.message}`);
      }
    }
  }

  function stopWatch() {
    watching = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch (_) {
        // Ignore already-closed watchers.
      }
    }
    watchers = [];
  }

  function stats() {
    return {
      roots: [...resolvedRoots],
      files: fileCount,
      chunks: chunks.length,
      indexedAt,
      watching,
    };
  }

  return {
    indexAll,
    search,
    formatContextBlock,
    stats,
    startWatch,
    stopWatch,
  };
}

module.exports = {
  createDesktopIndexer,
  EXCLUDED_DIRS,
  INDEXED_EXTENSIONS,
  isExcludedDir,
  isSecretFile,
  isSupportedFile,
};
