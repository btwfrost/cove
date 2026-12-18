// Unit checks for the server-side sound length reader.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_SOUND_SECONDS,
  audioSeconds,
  soundWithinLimit,
} from '../../server/audioDuration.mjs';

function wav(seconds, { byteRate = 8000, channels = 1, bits = 8 } = {}) {
  const dataBytes = Math.round(seconds * byteRate);
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0, 'latin1');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 'latin1');
  out.write('fmt ', 12, 'latin1');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(byteRate / channels / (bits / 8), 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(channels, 32);
  out.writeUInt16LE(bits, 34);
  out.write('data', 36, 'latin1');
  out.writeUInt32LE(dataBytes, 40);
  return out;
}

function flac(seconds, rate = 44100) {
  const out = Buffer.alloc(4 + 4 + 34);
  out.write('fLaC', 0, 'latin1');
  out[4] = 0x80; // last metadata block, STREAMINFO
  out.writeUIntBE(34, 5, 3);
  const body = 8;
  const total = Math.round(seconds * rate);
  out[body + 10] = (rate >> 12) & 0xff;
  out[body + 11] = (rate >> 4) & 0xff;
  out[body + 12] = ((rate & 0x0f) << 4) | (1 << 1); // 2 channels, 16-bit
  out[body + 13] = 0xf0; // bits per sample low 4 bits; total high 4 bits are 0
  out.writeUInt32BE(total >>> 0, body + 14);
  return out;
}

function opusOgg(seconds) {
  const preSkip = 312;
  const firstPayload = Buffer.alloc(19);
  firstPayload.write('OpusHead', 0, 'latin1');
  firstPayload[8] = 1;
  firstPayload[9] = 1;
  firstPayload.writeUInt16LE(preSkip, 10);
  firstPayload.writeUInt32LE(48000, 12);
  const first = Buffer.alloc(27 + 1 + 19);
  first.write('OggS', 0, 'latin1');
  first[5] = 0x02;
  first[26] = 1;
  first[27] = 19;
  firstPayload.copy(first, 28);
  // Second page starts a new packet and ends the stream, so keep its segment
  // count at zero: the granule is what matters here.
  const last = Buffer.alloc(27);
  last.write('OggS', 0, 'latin1');
  last[5] = 0x04;
  const granule = BigInt(Math.round(seconds * 48000) + preSkip);
  last.writeBigInt64LE(granule, 6);
  return Buffer.concat([first, last]);
}

function mp3(seconds, kbps = 128) {
  const sampleRate = 44100;
  const samplesPerFrame = 1152;
  const frameBytes = Math.floor((144 * kbps * 1000) / sampleRate);
  const frames = Math.max(2, Math.round((seconds * sampleRate) / samplesPerFrame));
  const out = Buffer.alloc(frames * frameBytes);
  for (let index = 0; index < frames; index += 1) {
    const at = index * frameBytes;
    // MPEG1 Layer III, 128 kbps, 44.1 kHz, stereo.
    out[at] = 0xff;
    out[at + 1] = 0xfb;
    out[at + 2] = 0x90;
    out[at + 3] = 0x00;
  }
  return out;
}

function oggPageBytes(flags = 0, seconds = 0) {
  const page = Buffer.alloc(27);
  page.write('OggS', 0, 'latin1');
  page[5] = flags;
  page.writeBigInt64LE(BigInt(Math.round(seconds * 48000)), 6);
  return page;
}

function m4a(seconds, timescale = 1000) {
  const ftyp = Buffer.alloc(20);
  ftyp.writeUInt32BE(20, 0);
  ftyp.write('ftyp', 4, 'latin1');
  ftyp.write('M4A ', 8, 'latin1');
  ftyp.write('isom', 16, 'latin1');
  const mvhd = Buffer.alloc(28);
  mvhd.writeUInt32BE(28, 0);
  mvhd.write('mvhd', 4, 'latin1');
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(Math.round(seconds * timescale), 24);
  const moov = Buffer.alloc(8);
  moov.writeUInt32BE(36, 0);
  moov.write('moov', 4, 'latin1');
  return Buffer.concat([ftyp, moov, mvhd]);
}

function webm(seconds) {
  const vint = (value) => Buffer.from([0x80 | value]);
  const scale = Buffer.alloc(3);
  scale.writeUIntBE(1_000_000, 0, 3);
  const secondsDuration = Buffer.alloc(8);
  secondsDuration.writeDoubleBE(seconds * 1000, 0);
  const infoBody = Buffer.concat([
    Buffer.from([0x2a, 0xd7, 0xb1]),
    vint(3),
    scale,
    Buffer.from([0x44, 0x89]),
    vint(8),
    secondsDuration,
  ]);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.from([0x15, 0x49, 0xa9, 0x66]),
    vint(infoBody.length),
    infoBody,
  ]);
}

test('sound length reader reads every accepted container', () => {
  for (const [label, bytes, expected] of [
    ['wav', wav(3), 3],
    ['flac', flac(3), 3],
    ['opus', opusOgg(3), 3],
    ['mp3', mp3(3), 3],
    ['m4a', m4a(3), 3],
    ['webm', webm(3), 3],
  ]) {
    const seconds = audioSeconds(bytes);
    assert.ok(seconds !== null, `${label} length was not read`);
    assert.ok(Math.abs(seconds - expected) < 0.12, `${label} length was ${seconds}`);
    assert.equal(soundWithinLimit(seconds), true, `${label} fits under the limit`);
  }
});

test('sound length reader rejects clips longer than ten seconds', () => {
  for (const [label, bytes] of [
    ['wav', wav(12)],
    ['flac', flac(12)],
    ['opus', opusOgg(12)],
    ['mp3', mp3(12)],
    ['m4a', m4a(12)],
    ['webm', webm(12)],
  ]) {
    const seconds = audioSeconds(bytes);
    assert.ok(seconds !== null && seconds > MAX_SOUND_SECONDS, `${label} long clip slipped through`);
    assert.equal(soundWithinLimit(seconds), false, `${label} long clip must be refused`);
  }
});

test('sound length reader refuses files it cannot measure', () => {
  assert.equal(audioSeconds(Buffer.alloc(0)), null);
  assert.equal(audioSeconds(Buffer.from('not audio at all')), null);
  assert.equal(audioSeconds(Buffer.from('RIFF\x00\x00\x00\x00WAVEjunk')), null);
  // A WAV header that lies about a huge data size is capped by the real bytes.
  const lying = wav(1);
  lying.writeUInt32LE(0xffffffff, 40);
  assert.ok(Math.abs(audioSeconds(lying) - 1) < 0.001);
  // An MPEG frame with a free bitrate cannot be measured, so it is refused.
  const free = Buffer.alloc(8000);
  free[0] = 0xff;
  free[1] = 0xfb;
  free[2] = 0x00;
  assert.equal(audioSeconds(free), null);
});

test('sound length reader refuses crafted headers and payloads', () => {
  // A Xing header that claims one frame while the file carries a large tail.
  const xing = Buffer.alloc(480_000);
  xing[0] = 0xff;
  xing[1] = 0xfb;
  xing[2] = 0x90;
  xing[3] = 0x00;
  xing.write('Xing', 36, 'latin1');
  xing.writeUInt32BE(0x01, 40);
  xing.writeUInt32BE(1, 44);
  assert.equal(soundWithinLimit(audioSeconds(xing)), false, 'fake Xing frame count accepted');

  // One 320 kbps frame followed by junk that would play for about 25 seconds.
  const fast = Buffer.alloc(400_000);
  fast[0] = 0xff;
  fast[1] = 0xfb;
  fast[2] = 0xe0;
  fast[3] = 0x00;
  assert.equal(soundWithinLimit(audioSeconds(fast)), false, 'one large frame accepted');

  // A fake Ogg page after the real end page must not shorten a long clip.
  const appended = Buffer.concat([opusOgg(12), oggPageBytes(0, 1)]);
  const longOgg = audioSeconds(appended);
  assert.ok(longOgg !== null && longOgg > MAX_SOUND_SECONDS, `fake end page gave ${longOgg}`);
  assert.equal(soundWithinLimit(longOgg), false);
  // A cut Ogg file that never reaches an end page is refused.
  const cut = opusOgg(3);
  assert.equal(audioSeconds(cut.subarray(0, cut.length - 5)), null);

  // Zero durations are not a valid short clip.
  assert.equal(audioSeconds(m4a(0)), null);
  assert.equal(audioSeconds(webm(0)), null);

  // A tiny mvhd duration with a large mdat payload is refused.
  const bigMdat = Buffer.alloc(8);
  bigMdat.writeUInt32BE(300_000, 0);
  bigMdat.write('mdat', 4, 'latin1');
  const tinyM4a = Buffer.concat([m4a(0.1), bigMdat, Buffer.alloc(300_000 - 8)]);
  assert.equal(audioSeconds(tinyM4a), null);

  // A WAV header whose byte rate disagrees with its sample size is refused.
  const wrongWav = wav(3);
  wrongWav.writeUInt32LE(1000, 28);
  assert.equal(audioSeconds(wrongWav), null);
});
