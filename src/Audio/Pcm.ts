// Interleaved s16 at any rate to 48kHz stereo by linear interpolation, keeping the first two channels
export function toStereo48k(input: Int16Array, rate: number, channels: number) {
  if (rate === 48000 && channels === 2) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  const frames = input.length / channels
  const step = rate / 48000
  const output = new Int16Array(Math.round(frames / step) * 2)
  for (let i = 0; i < output.length / 2; i++) {
    const pos = i * step
    const j = Math.floor(pos)
    const k = Math.min(j + 1, frames - 1)
    for (let c = 0; c < 2; c++) {
      const ch = Math.min(c, channels - 1)
      output[i * 2 + c] = Math.round(input[j * channels + ch] + (input[k * channels + ch] - input[j * channels + ch]) * (pos - j))
    }
  }
  return new Uint8Array(output.buffer)
}

// A 16-bit PCM WAV to 48kHz stereo s16le; throws on anything else
export function wavToStereo48k(wav: Uint8Array) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
  let format: { rate: number; channels: number } | undefined
  let at = 12 // after RIFF, its size and WAVE
  while (at + 8 <= wav.length) {
    const id = Buffer.from(wav.subarray(at, at + 4)).toString('latin1')
    const size = view.getUint32(at + 4, true)
    const start = at + 8
    if (id === 'fmt ') {
      if (size < 16 || start + 16 > wav.length) throw new Error('WAV has a truncated fmt chunk')
      const encoding = view.getUint16(start, true)
      const bits = view.getUint16(start + 14, true)
      if (encoding !== 1 || bits !== 16) throw new Error(`WAV is not 16-bit PCM (audio format ${encoding}, ${bits}-bit)`)
      format = { channels: view.getUint16(start + 2, true), rate: view.getUint32(start + 4, true) }
    } else if (id === 'data') {
      if (!format) throw new Error('WAV has no fmt chunk before its data')
      // A streamed WAV is written before its length is known, as 0 or 0xFFFFFFFF
      const end = size === 0 || size === 0xffffffff ? wav.length : start + size
      if (end > wav.length) throw new Error('WAV data is truncated')
      return pcmToStereo48k(wav.subarray(start, end), format.rate, format.channels)
    }
    at = start + size + (size % 2) // chunks are padded to an even length
  }
  throw new Error('WAV has no data chunk')
}

// Raw s16le bytes to 48kHz stereo; throws when the rate, the channels or the length cannot be right
export function pcmToStereo48k(pcm: Uint8Array, rate: number, channels: number) {
  // The lower bound also keeps a wrong header from inflating the audio
  if (!(rate >= 8000) || !(channels >= 1)) throw new Error(`audio has an invalid rate or channel count (${rate} Hz, ${channels} channels)`)
  if (pcm.length === 0) throw new Error('audio is empty')
  if (pcm.length % (2 * channels) !== 0) throw new Error('audio ends in a partial frame')
  // slice() copies, as Int16Array needs an even byte offset
  return toStereo48k(new Int16Array(pcm.slice().buffer), rate, channels)
}
