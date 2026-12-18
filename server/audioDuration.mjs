// Reads the length of an audio clip from its own header. The soundboard keeps
// clips to MAX_SOUND_SECONDS; the browser check is only a hint, so the server
// checks every upload too. Each format is read from the container structure,
// never from the file name or a claimed type.

export const MAX_SOUND_SECONDS = 10;
/** A small cushion for encoder padding and rounding. */
export const SOUND_SECONDS_TOLERANCE = 0.05;

/** Length of an audio clip in seconds, or null when it cannot be read. */
export function audioSeconds(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const head = buffer.subarray(0, 4).toString('latin1');
  let seconds = null;
  if (head === 'fLaC') seconds = flacSeconds(buffer);
  else if (head === 'OggS') seconds = oggSeconds(buffer);
  else if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WAVE'
  ) {
    seconds = wavSeconds(buffer);
  } else if (buffer.length > 8 && buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    seconds = mp4Seconds(buffer);
  } else if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    seconds = webmSeconds(buffer);
  } else {
    seconds = mp3Seconds(buffer);
  }
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}

/** True when the clip is within the soundboard limit. */
export function soundWithinLimit(seconds) {
  return seconds !== null && seconds <= MAX_SOUND_SECONDS + SOUND_SECONDS_TOLERANCE;
}

/* -------------------------------------------------------------------- wav */

function wavSeconds(buffer) {
  let offset = 12;
  let byteRate = 0;
  let dataBytes = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (body + 16 > buffer.length) return null;
      const channels = buffer.readUInt16LE(body + 2);
      const sampleRate = buffer.readUInt32LE(body + 4);
      byteRate = buffer.readUInt32LE(body + 8);
      const blockAlign = buffer.readUInt16LE(body + 12);
      // A WAV header must agree with itself. A small byteRate with a large
      // block size could stretch a long clip under the limit.
      if (!channels || !sampleRate || !blockAlign || byteRate !== sampleRate * blockAlign) {
        return null;
      }
    } else if (id === 'data') {
      const available = Math.max(0, buffer.length - body);
      // A streaming writer can put 0 or 0xFFFFFFFF for an unknown size. Trust
      // the bytes that are really here, never a wild header number.
      dataBytes = size === 0 || size === 0xffffffff ? available : Math.min(size, available);
      break;
    }
    if (size <= 0) break;
    offset = body + size + (size & 1);
  }
  if (!byteRate || dataBytes === null || dataBytes <= 0) return null;
  return dataBytes / byteRate;
}

/* ------------------------------------------------------------------- flac */

function flacSeconds(buffer) {
  let offset = 4;
  for (let blocks = 0; blocks < 16 && offset + 4 <= buffer.length; blocks += 1) {
    const header = buffer[offset];
    const last = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const size = buffer.readUIntBE(offset + 1, 3);
    const body = offset + 4;
    if (type === 0) {
      if (size < 34 || body + 18 > buffer.length) return null;
      const rate =
        (buffer[body + 10] << 12) | (buffer[body + 11] << 4) | (buffer[body + 12] >> 4);
      // The low 4 bits of byte 13 start the 36-bit stream sample count.
      const total =
        (buffer[body + 13] & 0x0f) * 0x100000000 + buffer.readUInt32BE(body + 14);
      if (!rate || !total) return null;
      return total / rate;
    }
    if (size <= 0) return null;
    offset = body + size;
    if (last) break;
  }
  return null;
}

/* -------------------------------------------------------------------- ogg */

function oggPage(buffer, offset) {
  if (offset + 27 > buffer.length) return null;
  if (buffer.subarray(offset, offset + 4).toString('latin1') !== 'OggS') return null;
  if (buffer[offset + 4] !== 0) return null;
  const segments = buffer[offset + 26];
  const table = offset + 27;
  if (table + segments > buffer.length) return null;
  let length = 0;
  for (let index = 0; index < segments; index += 1) length += buffer[table + index];
  const payload = table + segments;
  if (payload + length > buffer.length) return null;
  return {
    headerType: buffer[offset + 5],
    granule: buffer.readBigInt64LE(offset + 6),
    payload,
    length,
    end: payload + length,
  };
}

function oggSeconds(buffer) {
  if (buffer.length < 28) return null;
  const first = oggPage(buffer, 0);
  if (!first || !(first.headerType & 0x02)) return null;
  let rate = 0;
  let preSkip = 0;
  if (first.length >= 16) {
    const payload = buffer.subarray(first.payload, first.payload + first.length);
    if (payload.subarray(0, 8).toString('latin1') === 'OpusHead') {
      rate = 48000;
      if (payload.length >= 12) preSkip = payload.readUInt16LE(10);
    } else if (
      payload[0] === 1 &&
      payload.subarray(1, 7).toString('latin1') === 'vorbis'
    ) {
      rate = payload.readUInt32LE(12);
    }
  }
  if (!rate) return null;
  // Walk every page in order and stop at the end-of-stream page. A fake page
  // appended after the real end cannot shorten the clip, and a cut file that
  // never reaches its end page is refused.
  let offset = 0;
  let lastGranule = null;
  let ended = false;
  for (let pages = 0; offset < buffer.length && pages < 20_000; pages += 1) {
    const page = oggPage(buffer, offset);
    if (!page) return null;
    if (page.granule >= 0n) lastGranule = page.granule;
    offset = page.end;
    if (page.headerType & 0x04) {
      ended = true;
      break;
    }
  }
  if (!ended || lastGranule === null || lastGranule <= 0n) return null;
  const samples = Number(lastGranule) - preSkip;
  if (!Number.isFinite(samples) || samples <= 0) return null;
  return samples / rate;
}

/* -------------------------------------------------------------------- mp3 */

function mp3Header(buffer, offset) {
  if (offset + 4 > buffer.length) return null;
  if (buffer[offset] !== 0xff) return null;
  const b1 = buffer[offset + 1];
  const b2 = buffer[offset + 2];
  const b3 = buffer[offset + 3];
  if ((b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits === 0) return null;
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const layer = 4 - layerBits;
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const rateIndex = (b2 >> 2) & 0x03;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const baseRates = [44100, 48000, 32000];
  let sampleRate = baseRates[rateIndex];
  if (version === 2) sampleRate /= 2;
  if (version === 2.5) sampleRate /= 4;
  const mpeg1 =
    layer === 1
      ? [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448]
      : layer === 2
        ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384]
        : [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const mpeg2 =
    layer === 1
      ? [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const kbps = (version === 1 ? mpeg1 : mpeg2)[bitrateIndex];
  if (!kbps) return null;
  const padding = (b2 >> 1) & 0x01;
  const mono = ((b3 >> 6) & 0x03) === 3;
  const samplesPerFrame =
    layer === 1 ? 384 : layer === 2 ? 1152 : version === 1 ? 1152 : 576;
  const coefficient = layer === 1 ? 0 : layer === 2 ? 144 : version === 1 ? 144 : 72;
  const frameBytes =
    layer === 1
      ? Math.floor(((12 * kbps * 1000) / sampleRate + padding) * 4)
      : Math.floor((coefficient * kbps * 1000) / sampleRate) + padding;
  if (frameBytes < 4) return null;
  return { version, layer, kbps, sampleRate, mono, samplesPerFrame, frameBytes };
}

function mp3Seconds(buffer) {
  let start = 0;
  if (buffer.length >= 10 && buffer.subarray(0, 3).toString('latin1') === 'ID3') {
    const size =
      ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    start = 10 + size + (buffer[5] & 0x10 ? 10 : 0);
    if (start >= buffer.length) return null;
  }
  let end = buffer.length;
  if (end - start > 128 && buffer.subarray(end - 128, end - 125).toString('latin1') === 'TAG') {
    end -= 128;
  }
  // Some encoders write a few empty bytes before the first frame.
  let first = null;
  const scanLimit = Math.min(end - 4, start + 4096);
  for (let offset = start; offset <= scanLimit; offset += 1) {
    const header = mp3Header(buffer, offset);
    if (header && offset + header.frameBytes <= end) {
      first = { ...header, offset };
      break;
    }
  }
  if (!first) return null;
  // Walk the real MPEG frames. A Xing/Info frame count or one large frame
  // followed by junk can claim a short length, so the bytes themselves must
  // hold consecutive frames until the end.
  let offset = first.offset;
  let frames = 0;
  let samples = 0;
  while (offset + 4 <= end) {
    const header = mp3Header(buffer, offset);
    if (!header) break;
    if (
      header.sampleRate !== first.sampleRate ||
      header.version !== first.version ||
      header.layer !== first.layer
    ) {
      break;
    }
    if (offset + header.frameBytes > end) break;
    frames += 1;
    samples += header.samplesPerFrame;
    offset += header.frameBytes;
    if (frames > 100_000) return null;
    if (samples / first.sampleRate > 3600) return null;
  }
  if (frames < 2) return null;
  // Bytes after the last complete frame can only be a small tag. A large tail
  // means the file is not the audio it claims to be.
  if (end - offset > 4096) return null;
  return samples / first.sampleRate;
}

/* --------------------------------------------------------------- mp4 / m4a */

function mp4Seconds(buffer) {
  let offset = 0;
  let moovAt = null;
  let mdatBytes = 0;
  while (offset + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    let header = 8;
    if (size === 1) {
      if (offset + 16 > buffer.length) return null;
      const big = buffer.readBigUInt64BE(offset + 8);
      size = big > BigInt(buffer.length) ? buffer.length : Number(big);
      header = 16;
    } else if (size === 0) {
      size = buffer.length - offset;
    }
    if (size < header || offset + size > buffer.length) return null;
    if (type === 'moov') moovAt = { start: offset + header, end: offset + size };
    else if (type === 'mdat') mdatBytes += size - header;
    offset += size;
  }
  if (!moovAt) return null;
  const seconds = mp4MvhdSeconds(buffer, moovAt.start, moovAt.end);
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  // A tiny mvhd duration with a large media payload is a lie: even at a high
  // audio bitrate the payload alone would play longer than that.
  if (mdatBytes > seconds * 250_000 + 65_536) return null;
  return seconds;
}

function mp4MvhdSeconds(buffer, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    if (size < 8 || offset + size > end) return null;
    if (type === 'mvhd') {
      const body = offset + 8;
      if (body + 20 > end) return null;
      if (buffer[body] === 1) {
        if (body + 32 > end) return null;
        const timescale = buffer.readUInt32BE(body + 20);
        const duration = buffer.readBigUInt64BE(body + 24);
        if (!timescale || duration === 0xffffffffffffffffn) return null;
        return Number(duration) / timescale;
      }
      const timescale = buffer.readUInt32BE(body + 12);
      const duration = buffer.readUInt32BE(body + 16);
      if (!timescale || duration === 0xffffffff) return null;
      return duration / timescale;
    }
    offset += size;
  }
  return null;
}

/* ------------------------------------------------------------------- webm */

function readVint(buffer, offset, end) {
  if (offset >= end) return null;
  const first = buffer[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > end) return null;
  let value = first & (mask - 1);
  for (let index = 1; index < length; index += 1) value = value * 256 + buffer[offset + index];
  // All value bits set means "unknown size"; the element runs to its parent end.
  const unknown = length === 1 ? value === 0x7f : false;
  return { length, value, unknown };
}

function readElementId(buffer, offset, end) {
  if (offset >= end) return null;
  const first = buffer[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || offset + length > end) return null;
  let id = first;
  for (let index = 1; index < length; index += 1) id = id * 256 + buffer[offset + index];
  return { length, id };
}

function webmSeconds(buffer) {
  const infoId = Buffer.from([0x15, 0x49, 0xa9, 0x66]);
  let searchFrom = 4;
  while (searchFrom < buffer.length) {
    const at = buffer.indexOf(infoId, searchFrom);
    if (at === -1) break;
    const size = readVint(buffer, at + 4, buffer.length);
    if (size) {
      const start = at + 4 + size.length;
      const end = size.unknown ? buffer.length : Math.min(buffer.length, start + size.value);
      if (end > start) {
        const seconds = parseWebmInfo(buffer, start, end);
        if (seconds !== null) return seconds;
      }
    }
    searchFrom = at + 4;
  }
  return null;
}

function parseWebmInfo(buffer, start, end) {
  let offset = start;
  let scale = 1_000_000;
  let duration = null;
  while (offset < end) {
    const id = readElementId(buffer, offset, end);
    if (!id) break;
    const size = readVint(buffer, offset + id.length, end);
    if (!size) break;
    const body = offset + id.length + size.length;
    if (body > end) break;
    const bodyEnd = size.unknown ? end : Math.min(end, body + size.value);
    if (id.id === 0x2ad7b1 && size.value >= 1 && size.value <= 8 && body + size.value <= end) {
      let next = 0;
      for (let index = 0; index < size.value; index += 1) next = next * 256 + buffer[body + index];
      if (next > 0) scale = next;
    } else if (id.id === 0x4489 && body + size.value <= end) {
      if (size.value === 4) duration = buffer.readFloatBE(body);
      else if (size.value === 8) duration = buffer.readDoubleBE(body);
    }
    offset = bodyEnd;
  }
  if (duration === null || !Number.isFinite(duration) || duration <= 0 || !scale) return null;
  return (duration * scale) / 1e9;
}
