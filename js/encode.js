// Compressed export: Ogg Vorbis and MP3.
//
// Ogg Vorbis is what Godot 4 plays natively for music (AudioStreamOggVorbis), roughly a
// tenth the size of 16-bit WAV. MP3 plays everywhere else (and in Godot as
// AudioStreamMP3), for sharing renders outside the game.
//
// Both use encoders compiled to WebAssembly (wasm-media-encoders 0.7.0, MIT: libvorbis
// and libogg are BSD, LAME is LGPL — see js/vendor/wasm-media-encoders/NOTICE.md). Each
// is loaded on first use only, so it costs nothing until you export that format. The
// WASM is handed over as bytes rather than a URL so it works whatever MIME type the
// server sends.

const BASE = new URL('./vendor/wasm-media-encoders/', import.meta.url);
const encoders = new Map();
let libP = null;

function loadLibrary() {
  if (globalThis.WasmMediaEncoder) return Promise.resolve(globalThis.WasmMediaEncoder);
  if (!libP) {
    libP = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = new URL('WasmMediaEncoder.min.js', BASE).href;
      s.onload = () => (globalThis.WasmMediaEncoder ? resolve(globalThis.WasmMediaEncoder) : reject(new Error('Audio encoder did not load')));
      s.onerror = () => reject(new Error('Could not load the audio encoder'));
      document.head.appendChild(s);
    }).catch((e) => { libP = null; throw e; });
  }
  return libP;
}

/** mime: 'audio/ogg' | 'audio/mpeg'. One encoder instance per format, reused. */
function encoder(mime, wasmFile) {
  if (!encoders.has(mime)) {
    encoders.set(mime, (async () => {
      const lib = await loadLibrary();
      const res = await fetch(new URL(wasmFile, BASE));
      if (!res.ok) throw new Error(`Could not fetch ${wasmFile} (${res.status})`);
      return lib.createEncoder(mime, await res.arrayBuffer());
    })().catch((e) => { encoders.delete(mime); throw e; }));
  }
  return encoders.get(mime);
}

function run(enc, channels, type) {
  const parts = [];
  const n = channels[0].length, block = 16384;
  for (let i = 0; i < n; i += block) {
    const out = enc.encode(channels.map((c) => c.subarray(i, Math.min(n, i + block))));
    if (out.length) parts.push(out.slice()); // the encoder owns `out`: copy it
  }
  parts.push(enc.finalize().slice());
  return new Blob(parts, { type });
}

/**
 * channels: Float32Array[] (1 or 2), quality: Vorbis VBR quality −1…10
 * (≈ 3: 112 kb/s, 5: 160 kb/s, 6: 192 kb/s stereo at 44.1 kHz). Returns a Blob.
 */
export async function encodeOgg(channels, sampleRate, quality = 5) {
  if (channels.length < 1 || channels.length > 2) throw new Error('Ogg export supports mono or stereo');
  const enc = await encoder('audio/ogg', 'ogg.wasm');
  enc.configure({ channels: channels.length, sampleRate, vbrQuality: Math.max(-1, Math.min(10, quality)) });
  return run(enc, channels, 'audio/ogg');
}

// MP3 modes: 'v0'…'v9' = LAME VBR presets (V0 best), 'c64'…'c320' = constant bitrate.
export const MP3_MODES = ['v0', 'v2', 'v4', 'v6', 'c320', 'c256', 'c192', 'c160', 'c128', 'c96', 'c64'];
export const MP3_DEFAULT = 'v2';
const CBR = [8, 16, 24, 32, 40, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]; // what the library accepts

/** LAME settings for a mode at a sample rate. MPEG-2/2.5 rates (≤ 24 kHz) top out at 160 kb/s. */
export function mp3Settings(mode, sampleRate) {
  const m = /^([vc])(\d+)$/.exec(mode || MP3_DEFAULT) || ['', 'v', '2'];
  if (m[1] === 'v') return { vbrQuality: Math.max(0, Math.min(9, +m[2])) };
  const max = sampleRate <= 24000 ? 160 : 320;
  const want = Math.min(max, +m[2]);
  return { bitrate: CBR.filter((b) => b <= want).pop() || 64 };
}

export function describeMp3(mode) {
  const m = /^([vc])(\d+)$/.exec(mode || MP3_DEFAULT);
  return m && m[1] === 'c' ? `MP3 ${m[2]} kb/s` : `MP3 V${m ? m[2] : 2}`;
}

/** channels: Float32Array[] (1 or 2). mode: see MP3_MODES. Returns a Blob. */
export async function encodeMp3(channels, sampleRate, mode = MP3_DEFAULT) {
  if (channels.length < 1 || channels.length > 2) throw new Error('MP3 export supports mono or stereo');
  const enc = await encoder('audio/mpeg', 'mp3.wasm');
  // outputSampleRate pinned so LAME never resamples behind the export setting's back
  enc.configure({ channels: channels.length, sampleRate, outputSampleRate: sampleRate, ...mp3Settings(mode, sampleRate) });
  return run(enc, channels, 'audio/mpeg');
}

/** Encode a render result in the project's export format. Returns {blob, ext}. */
export async function encodeRender(r, exp, encodeWav) {
  if (exp.format === 'ogg') return { blob: await encodeOgg(r.channels, r.sampleRate, exp.oggQuality ?? 5), ext: 'ogg' };
  if (exp.format === 'mp3') return { blob: await encodeMp3(r.channels, r.sampleRate, exp.mp3Mode), ext: 'mp3' };
  return { blob: encodeWav(r.channels, r.sampleRate, exp.bitDepth, r.loop), ext: 'wav' };
}

/** Short label for the export format, e.g. "OGG q5", "MP3 V2", "WAV 16-bit". */
export function describeCodec(x) {
  if (x.format === 'ogg') return `OGG q${x.oggQuality ?? 5}`;
  if (x.format === 'mp3') return describeMp3(x.mp3Mode);
  return `WAV ${x.bitDepth === 32 ? '32f' : x.bitDepth + '-bit'}`;
}
