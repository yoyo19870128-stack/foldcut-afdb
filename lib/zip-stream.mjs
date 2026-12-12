/** Small, dependency-free ZIP writer. Each entry is loaded separately and emitted
 * under ReadableStream backpressure; entire archives are never held in memory. */
const encoder = new TextEncoder();
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[n] = value >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function record(length) {
  const bytes = new Uint8Array(length);
  return [bytes, new DataView(bytes.buffer)];
}

function dosDate(date) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

async function bytesFor(entry) {
  const data = typeof entry.data === 'function' ? await entry.data() : entry.data;
  if (typeof data === 'string') return encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('ZIP entry data must be text or bytes');
}

async function payloadFor(data, compress) {
  if (compress && data.length && typeof CompressionStream === 'function') {
    try {
      const stream = new Response(data).body.pipeThrough(new CompressionStream('deflate-raw'));
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      if (bytes.length < data.length) return { bytes, method: 8 };
    } catch { /* Older runtimes can still deliver a standard STORE archive. */ }
  }
  return { bytes: data, method: 0 };
}

async function* chunks(entries, date, compress) {
  const central = [];
  const seen = new Set();
  const stamp = dosDate(date);
  let offset = 0;
  for (const entry of entries) {
    if (!entry.name || entry.name.startsWith('/') || entry.name.split('/').some((p) => p === '..') || seen.has(entry.name)) {
      throw new Error('Invalid or duplicate ZIP entry');
    }
    seen.add(entry.name);
    const name = encoder.encode(entry.name);
    if (name.length > 65535 || central.length >= 65535) throw new Error('ZIP entry limit exceeded');
    const data = await bytesFor(entry);
    const crc = crc32(data);
    const payload = await payloadFor(data, compress);
    if (data.length > 0xffffffff || offset + 30 + name.length + payload.bytes.length > 0xffffffff) throw new Error('ZIP32 size limit exceeded');
    const localOffset = offset;
    const [header, view] = record(30);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true); // UTF-8 filenames.
    view.setUint16(8, payload.method, true);
    view.setUint16(10, stamp.time, true);
    view.setUint16(12, stamp.date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, payload.bytes.length, true);
    view.setUint32(22, data.length, true);
    view.setUint16(26, name.length, true);
    yield header;
    yield name;
    for (let index = 0; index < payload.bytes.length; index += 65536) yield payload.bytes.subarray(index, index + 65536);
    offset += header.length + name.length + payload.bytes.length;

    const [directory, dv] = record(46 + name.length);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 20, true);
    dv.setUint16(8, 0x0800, true);
    dv.setUint16(10, payload.method, true);
    dv.setUint16(12, stamp.time, true);
    dv.setUint16(14, stamp.date, true);
    dv.setUint32(16, crc, true);
    dv.setUint32(20, payload.bytes.length, true);
    dv.setUint32(24, data.length, true);
    dv.setUint16(28, name.length, true);
    dv.setUint32(42, localOffset, true);
    directory.set(name, 46);
    central.push(directory);
  }
  const centralOffset = offset;
  for (const entry of central) {
    yield entry;
    offset += entry.length;
  }
  const [end, view] = record(22);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, central.length, true);
  view.setUint16(10, central.length, true);
  view.setUint32(12, offset - centralOffset, true);
  view.setUint32(16, centralOffset, true);
  yield end;
}

export function zipStream(entries, date = new Date(), options = {}) {
  const iterator = chunks(entries, date, options.compress !== false)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() { await iterator.return?.(); },
  });
}
