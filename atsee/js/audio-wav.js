// In-browser MP3 -> WAV conversion — replaces the original project's
// server-side ffmpeg endpoint (POST /api/convert-to-wav).
//
// Same purpose: LiveATC archive MP3s are VBR stream dumps with no real seek
// table, so <audio> seeking drifts and the audio<->traffic sync drifts with
// it. Decoding the whole file to PCM and re-wrapping it as WAV gives every
// player an exact time->byte mapping. Same output as
// `ffmpeg -i in.mp3 -vn -c:a pcm_s16le out.wav`: 16-bit PCM at the source's
// own sample rate and channel count (read from the first MP3 frame header,
// so a 22.05 kHz mono LiveATC file stays 22.05 kHz mono instead of being
// upsampled to the sound card's 48 kHz).

const AudioWav = (() => {
  const MPEG_SAMPLE_RATES = {
    3: [44100, 48000, 32000], // MPEG-1
    2: [22050, 24000, 16000], // MPEG-2
    0: [11025, 12000, 8000],  // MPEG-2.5
  };

  // { sampleRate, channels } from the first valid MPEG audio frame header,
  // or null if this doesn't look like an MP3.
  function sniffMp3Format(bytes) {
    let i = 0;
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) { // "ID3" tag
      const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
      i = 10 + size + ((bytes[5] & 0x10) ? 10 : 0);
    }
    const end = Math.min(bytes.length - 4, i + 256 * 1024);
    for (; i < end; i++) {
      if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
      const version = (bytes[i + 1] >> 3) & 0x03; // 1 = reserved
      const layer = (bytes[i + 1] >> 1) & 0x03;   // 0 = reserved
      const bitrateIdx = (bytes[i + 2] >> 4) & 0x0f;
      const srIdx = (bytes[i + 2] >> 2) & 0x03;
      if (version === 1 || layer === 0 || bitrateIdx === 0x0f || srIdx === 3) continue;
      const channelMode = (bytes[i + 3] >> 6) & 0x03;
      return { sampleRate: MPEG_SAMPLE_RATES[version][srIdx], channels: channelMode === 3 ? 1 : 2 };
    }
    return null;
  }

  function encodeWav(audioBuffer) {
    const numCh = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const frames = audioBuffer.length;
    const dataBytes = frames * numCh * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let k = 0; k < s.length; k++) view.setUint8(off + k, s.charCodeAt(k)); };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);          // PCM fmt chunk size
    view.setUint16(20, 1, true);           // PCM
    view.setUint16(22, numCh, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numCh * 2, true);
    view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    const out = new Int16Array(buf, 44, frames * numCh);
    const chans = [];
    for (let c = 0; c < numCh; c++) chans.push(audioBuffer.getChannelData(c));
    let o = 0;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < numCh; c++) {
        let s = chans[c][f];
        s = s > 1 ? 1 : s < -1 ? -1 : s;
        out[o++] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
    }
    return buf;
  }

  function isSupported() {
    return typeof (window.OfflineAudioContext || window.webkitOfflineAudioContext) === 'function';
  }

  // Resolves to a WAV File, or null when no conversion is needed (the file
  // is already WAV).
  async function convertToWav(file) {
    if (/\.wav$/i.test(file.name) || file.type === 'audio/wav' || file.type === 'audio/x-wav') return null;
    const arrayBuffer = await file.arrayBuffer();
    const fmt = sniffMp3Format(new Uint8Array(arrayBuffer)) || { sampleRate: 44100, channels: 2 };
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Ctx(fmt.channels, 1, fmt.sampleRate);
    const audioBuffer = await new Promise((resolve, reject) => {
      // Callback form too, for older Safari, which never resolves the promise form.
      const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
    const wav = encodeWav(audioBuffer);
    return new File([wav], 'converted.wav', { type: 'audio/wav' });
  }

  return { isSupported, convertToWav, sniffMp3Format };
})();
