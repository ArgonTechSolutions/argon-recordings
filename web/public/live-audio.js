// The AudioContext resamples input. Output stays silent to prevent feedback.
class LiveAudio extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.samples = new Int16Array(options.processorOptions.frames)
    this.offset = 0
    this.port.onmessage = () => {
      this.finished = true
      this.flush(true)
    }
  }

  flush(finish) {
    const pcm = this.samples.slice(0, this.offset).buffer
    this.port.postMessage({ pcm, finish }, [pcm])
    this.offset = 0
  }

  process([channels]) {
    if (this.finished) return false
    if (!channels.length) return true
    for (let i = 0; i < channels[0].length; i++) {
      let value = 0
      for (const channel of channels) value += channel[i]
      this.samples[this.offset++] = Math.max(
        -32768,
        Math.min(32767, (value * 32768) / channels.length)
      )
      if (this.offset === this.samples.length) this.flush(false)
    }
    return true
  }
}
registerProcessor("live-audio", LiveAudio)
