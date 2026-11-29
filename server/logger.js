'use strict';

const VALID_LEVELS = new Set(['info', 'warn', 'error']);

function createLogger(options = {}) {
  const maxEntries = Math.max(50, Number(options.maxEntries) || 400);
  const secrets = new Set();
  const entries = [];
  const subscribers = new Set();
  let seq = 0;

  function addSecret(value) {
    if (typeof value === 'string' && value.trim().length >= 4) {
      secrets.add(value.trim());
    }
  }

  if (Array.isArray(options.secrets)) {
    for (const secret of options.secrets) {
      addSecret(secret);
    }
  }

  // Always redact known sensitive environment variables if configured.
  addSecret(process.env.PAESTREAM_METERED_TURN_API_KEY);
  addSecret(process.env.PAESTREAM_TURN_CREDENTIAL);
  addSecret(process.env.PAESTREAM_TURN_USERNAME);

  function redactString(input) {
    let text = String(input);
    text = text.replace(/([?&](?:apiKey|token|code|credential)=)[^&\s]+/gi, '$1[REDACTED]');
    for (const secret of secrets) {
      if (secret && text.includes(secret)) {
        text = text.split(secret).join('[REDACTED]');
      }
    }
    return text.length > 500 ? `${text.slice(0, 497)}...` : text;
  }

  function sanitizeMeta(meta, depth = 0) {
    if (meta === undefined || meta === null) return undefined;
    if (depth > 3) return '[Object]';
    if (typeof meta === 'string') return redactString(meta);
    if (typeof meta === 'number' || typeof meta === 'boolean') return meta;
    if (Array.isArray(meta)) {
      return meta.slice(0, 20).map((item) => sanitizeMeta(item, depth + 1));
    }
    if (typeof meta === 'object') {
      const out = {};
      let count = 0;
      for (const [k, v] of Object.entries(meta)) {
        if (count >= 24) break;
        const lowerKey = k.toLowerCase();
        if (
          lowerKey.includes('token') ||
          lowerKey.includes('secret') ||
          lowerKey.includes('password') ||
          lowerKey.includes('credential') ||
          lowerKey.includes('apikey')
        ) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = sanitizeMeta(v, depth + 1);
        }
        count += 1;
      }
      return out;
    }
    return redactString(meta);
  }

  function record(level, category, message, meta) {
    const safeLevel = VALID_LEVELS.has(level) ? level : 'info';
    const safeCategory = String(category || 'server').trim().toLowerCase().slice(0, 24) || 'server';
    const safeMessage = redactString(message || '');
    const safeMeta = sanitizeMeta(meta);

    seq += 1;
    const entry = {
      id: seq,
      ts: new Date().toISOString(),
      level: safeLevel,
      category: safeCategory,
      message: safeMessage
    };
    if (safeMeta !== undefined) {
      entry.meta = safeMeta;
    }

    entries.push(entry);
    if (entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }

    for (const listener of subscribers) {
      try {
        listener(entry);
      } catch {
        // Never allow a faulty log subscriber to crash server flows.
      }
    }

    return entry;
  }

  function info(category, message, meta) {
    return record('info', category, message, meta);
  }

  function warn(category, message, meta) {
    return record('warn', category, message, meta);
  }

  function error(category, message, meta) {
    return record('error', category, message, meta);
  }

  function getEntries(filter = {}) {
    let list = entries;
    if (filter.category && filter.category !== 'all') {
      const targetCat = String(filter.category).toLowerCase();
      list = list.filter((e) => e.category === targetCat);
    }
    if (filter.level && VALID_LEVELS.has(filter.level)) {
      list = list.filter((e) => e.level === filter.level);
    }
    const limit = Number(filter.limit);
    if (Number.isFinite(limit) && limit > 0 && list.length > limit) {
      return list.slice(list.length - Math.floor(limit));
    }
    return list.slice();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => {
      subscribers.delete(listener);
    };
  }

  function clear() {
    entries.length = 0;
  }

  return {
    addSecret,
    log: record,
    info,
    warn,
    error,
    getEntries,
    subscribe,
    clear
  };
}

module.exports = {
  createLogger
};
