import type { Transcript } from "./api"

type Segment = Transcript["segments"][number]

// Keep original IDs for attribution, corrections and citations. Only the
// player gets estimated positions inside a long, untimed provider turn.
export function navigationPassages(segments: Segment[], openAI: boolean) {
  return segments.flatMap((segment) => {
    const { start, end, text } = segment
    const duration = end - start
    const original = { ...segment, estimated: false }
    if (!openAI || segment.words?.length || duration < 15) return [original]

    const words = text.match(/\S+\s*/gu) ?? []
    const count = Math.min(
      Math.ceil(duration / 10),
      Math.floor(words.length / 4)
    )
    if (count < 2) return [original]

    const boundaries = [0]
    for (let i = 1; i < count; i++) {
      const target = Math.round((i * words.length) / count)
      const radius = Math.floor(words.length / count / 3)
      let cut = target
      for (let delta = 0; delta <= radius; delta++) {
        const pause = [target - delta, target + delta].find((index) =>
          /[.!?…。！？][”’"')]*\s*$/u.test(words[index - 1])
        )
        if (pause !== undefined) {
          cut = pause
          break
        }
      }
      boundaries.push(cut)
    }
    boundaries.push(words.length)
    const at = (index: number) => start + (duration * index) / words.length
    return boundaries.slice(0, -1).map((from, i) => ({
      ...segment,
      start: at(from),
      end: i === count - 1 ? end : at(boundaries[i + 1]),
      text: words
        .slice(from, boundaries[i + 1])
        .join("")
        .trim(),
      estimated: from !== 0,
    }))
  })
}
