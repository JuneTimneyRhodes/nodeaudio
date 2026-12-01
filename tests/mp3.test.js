import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mp3Settings, describeMp3, MP3_MODES } from '../js/encode.js';

// Run the vendored UMD bundle the way a <script> tag would, then encode with the
// vendored mp3.wasm — the exact files the app ships.
const dir = new URL('../js/vendor/wasm-media-encoders/', import.meta.url);
const lib = (() => {
  const g = {};
  new Function('globalThis', 'self', readFileSync(new URL('WasmMediaEncoder.min.js', dir), 'utf8'))(g, g);
  return g.WasmMediaEncoder;
})();
const wasm = readFileSync(new URL('mp3.wasm', dir));

async function encode(channels, sampleRate, mode) {
  const enc = await lib.createEncoder('audio/mpeg', wasm);
  enc.configure({ channels: channels.length, sampleRate, outputSampleRate: sampleRate, ...mp3Settings(mode, sampleRate) });
  const parts = [];
  for (let i = 0; i < channels[0].length; i += 16384) parts.push(enc.encode(channels.map((c) => c.subarray(i, i + 16384))).slice());
  parts.push(enc.finalize().slice());
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

const tone = (sec, sr, f) => Float32Array.from({ length: Math.round(sec * sr) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / sr));

// First MPEG audio frame header (skipping an ID3v2 tag if there is one).
function firstFrame(buf) {
  let i = buf.subarray(0, 3).toString('latin1') === 'ID3' ? 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]) : 0;
  for (; i < buf.length - 4; i++) if (buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0) break;
  const h = buf.readUInt32BE(i);
  const version = (h >> 19) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5
  const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }[version];
  return { at: i, layer: (h >> 17) & 3, sampleRate: rates[(h >> 10) & 3], mono: ((h >> 6) & 3) === 3 };
}

test('vendored encoder produces a valid stereo MP3 (VBR)', async () => {
  const sr = 44100;
  const mp3 = await encode([tone(2, sr, 440), tone(2, sr, 660)], sr, 'v2');
  const f = firstFrame(mp3);
  assert.equal(f.layer, 1, 'Layer III');
  assert.equal(f.sampleRate, sr);
  assert.equal(f.mono, false);
  assert.ok(mp3.length < 2 * sr * 2 * 2 / 4, `much smaller than 16-bit WAV (${mp3.length} bytes)`);
});

test('mono CBR at the game rate (22050 Hz) keeps its rate', async () => {
  const mp3 = await encode([tone(0.5, 22050, 880)], 22050, 'c320'); // clamped to 160 for MPEG-2
  const f = firstFrame(mp3);
  assert.equal(f.sampleRate, 22050);
  assert.equal(f.mono, true);
});

test('every listed mode encodes at every export rate', async () => {
  for (const sr of [11025, 22050, 32000, 44100, 48000]) {
    for (const mode of MP3_MODES) {
      const mp3 = await encode([tone(0.1, sr, 440)], sr, mode);
      assert.equal(firstFrame(mp3).sampleRate, sr, `${mode} @ ${sr}`);
    }
  }
});

test('mode settings and labels', () => {
  assert.deepEqual(mp3Settings('v0', 44100), { vbrQuality: 0 });
  assert.deepEqual(mp3Settings('c192', 44100), { bitrate: 192 });
  assert.deepEqual(mp3Settings('c320', 22050), { bitrate: 160 });
  assert.deepEqual(mp3Settings(undefined, 44100), { vbrQuality: 2 });
  assert.equal(describeMp3('c128'), 'MP3 128 kb/s');
  assert.equal(describeMp3('v2'), 'MP3 V2');
});
