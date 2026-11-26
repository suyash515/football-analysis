// HTTP single byte-range parsing (spec §3.2).
// Multi-range and malformed headers are ignored (RFC 9110 permits ignoring Range) → full 200 response.

/**
 * @returns {{type:'full'} | {type:'range', start:number, end:number} | {type:'unsatisfiable'}}
 */
export function parseRange(header, size) {
  if (header === undefined || header === null || header === '') return { type: 'full' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return { type: 'full' }; // malformed or multi-range (contains ',') → ignore
  const [, s, e] = m;
  if (s === '' && e === '') return { type: 'full' };
  let start;
  let end;
  if (s === '') {
    // suffix: last N bytes
    const n = Number(e);
    if (!Number.isSafeInteger(n)) return { type: 'full' };
    if (n === 0 || size === 0) return { type: 'unsatisfiable' };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(s);
    end = e === '' ? size - 1 : Number(e);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { type: 'full' };
    if (e !== '' && end < start) return { type: 'full' }; // syntactically invalid → ignore
    if (start >= size) return { type: 'unsatisfiable' };
    end = Math.min(end, size - 1);
  }
  return { type: 'range', start, end };
}
