import path from 'node:path';

// Shared path/identifier helpers used by both the native host and the durable
// repository. Keeping one copy means the two sides can never disagree about
// which ids, paths and attachment extensions are safe.

export function segment(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(value)) throw new Error('Unsafe or missing identifier');
  return value;
}

// Resolve `parts` under `base` and refuse anything that escapes it. Used for
// every repository path so a crafted id can never traverse outside a scope.
export function safeJoin(base, ...parts) {
  const root = path.resolve(base);
  const target = path.resolve(root, ...parts);
  if (!target.startsWith(root + path.sep)) throw new Error('Unsafe repository path');
  return target;
}

export function fileExtension(meta = {}) {
  const ext = meta.fileName ? path.extname(meta.fileName) : '';
  if (/^\.[a-zA-Z0-9]{1,16}$/.test(ext)) return ext;
  return ({ 'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' })[meta.contentType?.split(';')[0].trim()] || '';
}
