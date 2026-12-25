import { describe, expect, it } from "vitest"
import { AUDIO_ONLY_WANT, listVariants, parseMedia, pickVariant } from "./playlist"

// Una lista maestra como las de Twitch: cada variante con su grupo de vídeo y su nombre.
const master = (...variants: readonly (readonly [string, number, number])[]): string =>
  [
    "#EXTM3U",
    ...variants.flatMap(([resolution, fps, bandwidth]) => {
      const name = `${resolution.split("x")[1]}p${fps === 30 ? "" : fps}`
      return [
        `#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="${name}",NAME="${name}"`,
        `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${resolution},VIDEO="${name}",FRAME-RATE=${fps}.000`,
        `https://v.example/${name}.m3u8`,
      ]
    }),
  ].join("\n")

const at30 = master(["1920x1080", 30, 6000], ["1280x720", 30, 3000], ["852x480", 30, 1500])

describe("pickVariant", () => {
  it("sin calidad pedida, la de más ancho de banda", () => {
    expect(pickVariant(at30, null)?.name).toBe("1080p")
  })

  it("la pedida, si el canal la tiene", () => {
    expect(pickVariant(at30, { fps: 30, resolution: "1280x720" })?.name).toBe("720p")
  })

  it("si no la tiene, la misma resolución con otros fotogramas por segundo", () => {
    expect(pickVariant(at30, { fps: 60, resolution: "1280x720" })?.name).toBe("720p")
  })

  it("si tampoco, la mejor que no pase de esa resolución", () => {
    expect(pickVariant(at30, { fps: 60, resolution: "1664x936" })?.name).toBe("720p")
  })

  it("y si todas pasan de ella, la de más ancho de banda", () => {
    expect(pickVariant(at30, { fps: 30, resolution: "284x160" })?.name).toBe("1080p")
  })
})

describe("solo audio", () => {
  const withAudio = [
    at30,
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="audio_only",NAME="audio_only",AUTOSELECT=NO,DEFAULT=NO',
    '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2",VIDEO="audio_only"',
    "https://v.example/audio_only.m3u8",
  ].join("\n")

  it("la de solo audio, que no sale entre las de vídeo", () => {
    expect(pickVariant(withAudio, AUDIO_ONLY_WANT)).toMatchObject({
      fps: 0,
      resolution: "audio_only",
      url: "https://v.example/audio_only.m3u8",
    })
    expect(listVariants(withAudio).map((variant) => variant.name)).toEqual([
      "1080p",
      "720p",
      "480p",
    ])
  })

  it("si el canal no la da, el vídeo que menos gasta", () => {
    expect(pickVariant(at30, AUDIO_ONLY_WANT)?.name).toBe("480p")
  })
})

describe("LIVE-SEQUENCE", () => {
  const list = (...lines: string[]): string =>
    ["#EXTM3U", "#EXT-X-TARGETDURATION:5", ...lines]
      .flatMap((line) => (line.startsWith("#EXTINF") ? [line, "https://x/s.ts"] : [line]))
      .join("\n")
  const live = (n: number): string[] => Array.from({ length: n }, () => "#EXTINF:2.000,live")
  const ads = (n: number): string[] => Array.from({ length: n }, () => "#EXTINF:2.002,Amazon|1")

  // Como las del 29 de octubre en opoartstudy, al acabar un anuncio a mitad de emisión.
  it("la que va delante del primer fragmento en directo, aunque haya otra después del anuncio", () => {
    const parsed = parseMedia(
      list(
        "#EXT-X-MEDIA-SEQUENCE:128",
        "#EXT-X-TWITCH-LIVE-SEQUENCE:8948",
        ...live(5),
        "#EXT-X-DISCONTINUITY",
        ...ads(11),
        "#EXT-X-DISCONTINUITY",
        "#EXT-X-TWITCH-LIVE-SEQUENCE:8963",
        ...live(2),
      ),
    )
    expect(parsed.liveSequence).toBe(8948)
    expect(parsed.segments[0]?.seq).toBe(128)
  })

  it("tras un anuncio de entrada, la que va delante del directo", () => {
    const parsed = parseMedia(
      list(
        "#EXT-X-MEDIA-SEQUENCE:0",
        ...ads(3),
        "#EXT-X-DISCONTINUITY",
        "#EXT-X-TWITCH-LIVE-SEQUENCE:8573",
        ...live(2),
      ),
    )
    expect(parsed.liveSequence).toBe(8573)
  })

  it("sin fragmentos en directo, la última", () => {
    expect(parseMedia(list("#EXT-X-TWITCH-LIVE-SEQUENCE:5", ...ads(2))).liveSequence).toBe(5)
  })
})

describe("metadatos de anuncio (adBreak)", () => {
  it("calcula el tiempo restante de un preroll simple a partir de PDT", () => {
    const text = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-25T10:00:00.000Z",DURATION=15.235,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL",X-TV-TWITCH-AD-POD-LENGTH="1",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-FILLED-DURATION="15"',
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-25T10:00:10.000Z",
      "#EXTINF:2.000,Amazon|1",
      "https://x/ad1.ts",
    ].join("\n")
    const parsed = parseMedia(text)
    expect(parsed.adBreak?.rollType).toBe("PREROLL")
    expect(parsed.adBreak?.podLength).toBe(1)
    expect(parsed.adBreak?.remainingS).toBeCloseTo(3.235, 2)
  })

  it("calcula el tiempo total restante en un bloque largo MIDROLL de varios anuncios", () => {
    const text = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      '#EXT-X-DATERANGE:ID="stitched-ad-2",CLASS="twitch-stitched-ad",START-DATE="2026-12-25T10:00:00.000Z",DURATION=30.000,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL",X-TV-TWITCH-AD-POD-LENGTH="6",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-FILLED-DURATION="180"',
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-25T10:00:04.000Z",
      "#EXTINF:2.000,Amazon|1",
      "https://x/ad1.ts",
    ].join("\n")
    const parsed = parseMedia(text)
    expect(parsed.adBreak?.rollType).toBe("MIDROLL")
    expect(parsed.adBreak?.podLength).toBe(6)
    expect(parsed.adBreak?.remainingS).toBeCloseTo(174, 1)
  })

  it("devuelve adBreak null cuando el último fragmento ya es en directo", () => {
    const text = [
      "#EXTM3U",
      '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-25T10:00:00.000Z",DURATION=15.000,X-TV-TWITCH-AD-ROLL-TYPE="PREROLL"',
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-25T10:00:16.000Z",
      "#EXTINF:2.000,live",
      "https://x/live.ts",
    ].join("\n")
    expect(parseMedia(text).adBreak).toBeNull()
  })
})
