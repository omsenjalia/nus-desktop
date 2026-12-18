'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Creates a JSONL audit logger backed by a local file.
 * @param {object} opts
 * @param {string} opts.filePath
 * @param {() => number} [opts.now]
 */
function createAuditLogger({ filePath, now = () => Date.now() } = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('createAuditLogger requires a filePath');
  }

  function log(entry) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const record =
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? { ts: new Date(now()).toISOString(), ...entry }
        : { ts: new Date(now()).toISOString(), detail: entry };
    fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
    return record;
  }

  function readRecent(limit = 50) {
    if (!fs.existsSync(filePath) || limit <= 0) {
      return [];
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const entries = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        // Ignore partial or malformed lines so audit reading stays resilient.
      }
    }
    return entries.slice(-limit);
  }

  return {
    log,
    readRecent,
  };
}

module.exports = {
  createAuditLogger,
};
