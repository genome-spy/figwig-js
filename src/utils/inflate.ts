import { Inflate } from 'pako-esm2'
import { check, FigWigError } from './binary.js'

/** A writer-recorded full-flush fragment, independently decodable without history. */
export function inflateRestart(
  bytes: Uint8Array,
  expected: number,
  limit: number,
): Uint8Array {
  check(
    Number.isSafeInteger(expected) && expected > 0 && expected <= limit,
    'inflated allocation exceeds maxInflatedBytes',
  )
  check(
    bytes.length >= 4 &&
      bytes[bytes.length - 4] === 0 &&
      bytes[bytes.length - 3] === 0 &&
      bytes[bytes.length - 2] === 255 &&
      bytes[bytes.length - 1] === 255,
    'invalid summary restart full-flush marker',
  )
  const input = new Uint8Array(bytes.length + 2),
    out = new Uint8Array(expected)
  input.set(bytes)
  input.set([3, 0], bytes.length)
  const inflater = new Inflate({
    raw: true,
    chunkSize: Math.min(65536, expected + 1),
  })
  let count = 0
  inflater.onData = (data) => {
    check(
      count + data.length <= expected,
      'summary restart expands beyond declared size',
    )
    out.set(data, count)
    count += data.length
  }
  try {
    inflater.push(input, false)
  } catch (cause) {
    if (cause instanceof FigWigError) throw cause
    throw new FigWigError('corrupt summary restart DEFLATE', { cause })
  }
  check(
    inflater.err === 0 &&
      inflater.ended &&
      count === expected &&
      inflater.strm?.next_in === input.length,
    'corrupt, truncated, trailing, or wrong-sized summary restart',
  )
  return out
}

/** A single RFC1950 stream: bounded output, Adler32, and no trailing bytes. */
export function inflateZlib(
  bytes: Uint8Array,
  expected: number | { retain: number },
  limit: number,
): Uint8Array {
  const bound = typeof expected === 'number' ? expected : limit
  check(
    Number.isSafeInteger(bound) && bound >= 0 && bound <= limit,
    'inflated allocation exceeds maxInflatedBytes',
  )
  check(bytes.length >= 6, 'truncated zlib stream')
  const cmf = bytes[0],
    flg = bytes[1]
  check(
    (cmf & 15) === 8 &&
      cmf >>> 4 <= 7 &&
      ((cmf << 8) + flg) % 31 === 0 &&
      !(flg & 32),
    'invalid or dictionary-dependent zlib header',
  )
  // Validate extension bytes too, but retain only the known page prefix.
  const out = new Uint8Array(
    typeof expected === 'number' ? expected : Math.min(expected.retain, limit),
  )
  const inflater = new Inflate({
    raw: true,
    chunkSize: Math.min(65536, bound + 1),
    windowBits: (cmf >>> 4) + 8,
  })
  let count = 0,
    a = 1,
    b = 0
  inflater.onData = (data) => {
    const part = data as Uint8Array
    check(
      count + part.length <= bound,
      'zlib stream expands beyond its declared size',
    )
    if (count + part.length <= out.length) out.set(part, count)
    else if (count < out.length)
      out.set(part.subarray(0, out.length - count), count)
    count += part.length
    for (let at = 0; at < part.length; at += 5552) {
      const end = Math.min(part.length, at + 5552)
      let j = at
      // Eight byte updates combined algebraically, without signed bitwise
      // arithmetic. The unchanged 5552-byte window keeps both sums exact.
      for (; j + 8 <= end; j += 8) {
        const x0 = part[j],
          x1 = part[j + 1],
          x2 = part[j + 2],
          x3 = part[j + 3],
          x4 = part[j + 4],
          x5 = part[j + 5],
          x6 = part[j + 6],
          x7 = part[j + 7]
        b +=
          8 * a +
          8 * x0 +
          7 * x1 +
          6 * x2 +
          5 * x3 +
          4 * x4 +
          3 * x5 +
          2 * x6 +
          x7
        a += x0 + x1 + x2 + x3 + x4 + x5 + x6 + x7
      }
      for (; j < end; j++) {
        a += part[j]
        b += a
      }
      a %= 65521
      b %= 65521
    }
  }
  try {
    // The finish flag can accept incomplete DEFLATE in this Pako fork. Let a
    // real end marker finish the stream, then require ended below.
    inflater.push(bytes.subarray(2, -4), false)
  } catch (e) {
    if (e instanceof FigWigError) throw e
    throw new FigWigError('corrupt DEFLATE payload', { cause: e })
  }
  // Raw mode lets us check that one DEFLATE stream consumed the entire payload.
  check(
    inflater.err === 0 &&
      inflater.ended &&
      (typeof expected !== 'number' || count === expected) &&
      inflater.strm?.next_in === bytes.length - 6,
    'corrupt, truncated, trailing, or wrong-sized zlib stream',
  )
  const checksum = new DataView(
    bytes.buffer,
    bytes.byteOffset + bytes.length - 4,
    4,
  ).getUint32(0)
  check(((b << 16) | a) >>> 0 === checksum, 'zlib Adler-32 mismatch')
  return typeof expected === 'number' ? out : out.subarray(0, count)
}
