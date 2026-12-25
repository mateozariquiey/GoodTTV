// Listas HLS de Twitch: la maestra (variantes y emisión) y la de medios (fragmentos, prefetch y anuncios).

// Atributos «CLAVE=valor» de una etiqueta HLS (con o sin comillas).
export const attrs = (text: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    [...text.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, key = "", value = ""]) => [
      key,
      value.replace(/^"|"$/g, ""),
    ]),
  )

export type Variant = {
  readonly bandwidth: number
  readonly codecs?: string
  readonly fps: number
  readonly name: string
  readonly resolution: string
  readonly url: string
}

export type Want = { readonly fps: number; readonly resolution: string }

// Solo audio (VIDEO="audio_only" en la lista maestra, sin resolución): lo que pide Android con la pantalla apagada, unos
// 160 kbit/s en vez de varios Mbit/s. Se pide como las demás, «audio_only@0».
export const AUDIO_ONLY = "audio_only"
export const AUDIO_ONLY_WANT: Want = { fps: 0, resolution: AUDIO_ONLY }

// Leer cada maestra una vez. Mantener el audio aparte para que nunca aparezca entre las calidades de vídeo.
export const parseVariants = (master: string) => {
  const names = new Map<string, string>()
  const variants: Variant[] = []
  let audio: Variant | undefined
  let pending: Readonly<Record<string, string>> | null = null
  for (const line of master.split("\n")) {
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const media = attrs(line.slice(13))
      if (media["GROUP-ID"] !== undefined && media["NAME"] !== undefined) {
        names.set(media["GROUP-ID"], media["NAME"])
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) pending = attrs(line.slice(18))
    else if (pending !== null && line !== "" && !line.startsWith("#")) {
      const resolution = pending["RESOLUTION"]
      const common = {
        bandwidth: Number(pending["BANDWIDTH"] ?? 0),
        ...(pending["CODECS"] === undefined ? {} : { codecs: pending["CODECS"] }),
        url: line.trim(),
      }
      if (resolution !== undefined) {
        variants.push({
          ...common,
          fps: Math.round(Number(pending["FRAME-RATE"] ?? 30)),
          name: names.get(pending["VIDEO"] ?? "") ?? resolution,
          resolution,
        })
      } else if (pending["VIDEO"] === AUDIO_ONLY) {
        audio ??= { ...common, ...AUDIO_ONLY_WANT, name: AUDIO_ONLY }
      }
      pending = null
    }
  }
  return { audio, variants: variants.sort((a, b) => b.bandwidth - a.bandwidth) }
}

export const listVariants = (master: string): readonly Variant[] => parseVariants(master).variants

const heightOf = (resolution: string): number => Number(resolution.split("x")[1] ?? 0)

// Si el canal no tiene la calidad pedida, la misma resolución a otros fps o la mejor que no pase de ella.
// Solo audio si lo hay, o el vídeo que menos gasta.
export const matchVariant = (
  variants: readonly Variant[],
  want: Want | null,
  audio?: Variant,
): Variant | undefined => {
  if (want === null) return variants[0]
  if (want.resolution === AUDIO_ONLY) return audio ?? variants.at(-1)
  return (
    variants.find((v) => v.resolution === want.resolution && v.fps === want.fps) ??
    variants.find((v) => v.resolution === want.resolution) ??
    variants.find((v) => heightOf(v.resolution) <= heightOf(want.resolution)) ??
    variants[0]
  )
}

export const pickVariant = (master: string, want: Want | null): Variant | undefined => {
  const { audio, variants } = parseVariants(master)
  return matchVariant(variants, want, audio)
}

// BROADCAST-ID identifica la emisión: cambia si el canal termina y vuelve a emitir.
export const broadcastIdOf = (master: string): string | null => {
  const info = master.split("\n").find((line) => line.startsWith("#EXT-X-TWITCH-INFO:"))
  return info === undefined ? null : (attrs(info.slice(19))["BROADCAST-ID"] ?? null)
}

export type MediaSegment = {
  ad: boolean
  readonly duration: number
  readonly map: string | null
  readonly pdt: string | null
  readonly prefetch: boolean
  readonly seq: number
  readonly title: string
  readonly url: string
}

export type AdBreak = {
  readonly duration: number | null // duración del anuncio actual (s)
  readonly podFilledDuration: number | null // duración total del bloque de anuncios (s)
  readonly podLength: number | null // cuántos anuncios trae el bloque
  readonly podPosition: number | null // índice (0-based) del anuncio actual dentro del bloque
  readonly remainingS: number | null // segundos estimados hasta el final del bloque en esta lista
  readonly rollType: string | null // PREROLL, MIDROLL…
}

export type MediaPlaylist = {
  readonly adBreak: AdBreak | null
  readonly liveSequence: number | null
  readonly segments: readonly MediaSegment[]
}

const numberAttr = (value: string | undefined): number | null => {
  if (value === undefined || value === "") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

// Lista de medios. Con prefetch, los #EXT-X-TWITCH-PREFETCH (baja latencia) se añaden al final como fragmentos.
// Anuncio: título distinto de "live" (Twitch pone "Amazon|…") o fecha dentro de un DATERANGE twitch-stitched-ad.
// Un prefetch es anuncio si hay una discontinuidad tras el último fragmento normal (Twitch la pone justo antes del
// anuncio) o si el anterior ya lo era, como en Streamlink. liveSequence: #EXT-X-TWITCH-LIVE-SEQUENCE, la numeración
// común del primer fragmento en directo de la lista: la etiqueta que va delante de él. Al acabar un anuncio, la lista
// lleva otra para el tramo de después (29 oct); con ella, el de antes quedaba 10-15 índices desplazado.
export const parseMedia = (text: string, prefetch = false): MediaPlaylist => {
  const segments: MediaSegment[] = []
  const adRanges: (readonly [number, number])[] = []
  let lastAdRange: {
    readonly duration: number | null
    readonly podFilledDuration: number | null
    readonly podLength: number | null
    readonly podPosition: number | null
    readonly rollType: string | null
    readonly startMs: number
  } | null = null
  let serverTimeMs: number | null = null
  let seq = 0
  let duration = 0
  let title = ""
  let pdt: string | null = null
  let map: string | null = null
  let discontinuity = false
  let liveSequence: number | null = null // la última vista
  let firstLive: number | null | undefined // la que va delante del primer fragmento en directo
  for (const line of text.split("\n")) {
    if (prefetch && line.startsWith("#EXT-X-TWITCH-PREFETCH:")) {
      const last = segments.at(-1)
      const guess =
        last?.pdt == null
          ? null
          : new Date(Date.parse(last.pdt) + last.duration * 1000).toISOString()
      segments.push({
        ad: discontinuity || last?.ad === true,
        duration: last?.duration ?? 2,
        map,
        pdt: guess,
        prefetch: true,
        seq,
        title: "",
        url: line.slice(23).trim(),
      })
      seq++
      continue
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = Number(line.slice(22))
    else if (line.startsWith("#EXT-X-TWITCH-LIVE-SEQUENCE:")) liveSequence = Number(line.slice(28))
    else if (line.startsWith("#EXT-X-MAP:")) map = attrs(line.slice(11))["URI"] ?? null
    else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pdt = line.slice(25).trim()
    else if (
      line.startsWith("#EXT-X-DISCONTINUITY") &&
      !line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")
    ) {
      discontinuity = true
    } else if (line.startsWith("#EXT-X-DATERANGE:")) {
      const range = attrs(line.slice(17))
      if (range["CLASS"] === "timestamp") {
        const s = numberAttr(range["X-SERVER-TIME"])
        if (s !== null) serverTimeMs = s * 1000
      } else if (
        range["CLASS"] === "twitch-stitched-ad" ||
        range["ID"]?.startsWith("stitched-ad-")
      ) {
        const start = Date.parse(range["START-DATE"] ?? "")
        const adDuration = numberAttr(range["DURATION"])
        if (Number.isFinite(start) && adDuration !== null) {
          adRanges.push([start, start + adDuration * 1000])
        }
        lastAdRange = {
          duration: adDuration,
          podFilledDuration: numberAttr(range["X-TV-TWITCH-AD-POD-FILLED-DURATION"]),
          podLength: numberAttr(range["X-TV-TWITCH-AD-POD-LENGTH"]),
          podPosition: numberAttr(range["X-TV-TWITCH-AD-POD-POSITION"]),
          rollType: range["X-TV-TWITCH-AD-ROLL-TYPE"] ?? null,
          startMs: start,
        }
      }
    } else if (line.startsWith("#EXTINF:")) {
      const value = line.slice(8)
      const comma = value.indexOf(",")
      duration = Number(value.slice(0, comma))
      title = value.slice(comma + 1).trim()
    } else if (line !== "" && !line.startsWith("#")) {
      if (firstLive === undefined && title === "live") firstLive = liveSequence
      segments.push({
        ad: title !== "" && title !== "live",
        duration,
        map,
        pdt,
        prefetch: false,
        seq,
        title,
        url: line.trim(),
      })
      seq++
      title = ""
      pdt = null
      discontinuity = false
    }
  }
  // Los DATERANGE pueden venir después de los fragmentos que cubren: se aplican al final.
  for (const segment of segments) {
    const date = segment.pdt === null ? Number.NaN : Date.parse(segment.pdt)
    if (adRanges.some(([start, end]) => date >= start && date < end)) segment.ad = true
  }
  const lastRegular = [...segments].reverse().find((s) => !s.prefetch)
  let adBreak: AdBreak | null = null
  if (lastRegular?.ad === true && lastAdRange !== null) {
    const posMs =
      lastRegular.pdt !== null && Number.isFinite(Date.parse(lastRegular.pdt))
        ? Date.parse(lastRegular.pdt) + lastRegular.duration * 1000
        : serverTimeMs
    const {
      duration: adDur,
      podFilledDuration: filled,
      podLength,
      podPosition,
      rollType,
      startMs,
    } = lastAdRange
    let remainingS: number | null = null
    if (adDur !== null) {
      const elapsedS =
        posMs !== null && Number.isFinite(startMs) ? Math.max(0, (posMs - startMs) / 1000) : 0
      const currentRem = Math.max(0, adDur - elapsedS)
      const moreAds =
        podLength !== null && podLength > 1 && podPosition !== null && podPosition < podLength - 1
          ? podLength - 1 - podPosition
          : 0
      if (moreAds === 0) {
        remainingS = currentRem
      } else if (podPosition === 0 && filled !== null && filled > adDur) {
        remainingS = Math.max(currentRem, filled - elapsedS)
      } else {
        const eachS =
          filled !== null && podLength !== null && podLength > 0 ? filled / podLength : adDur
        remainingS = currentRem + moreAds * eachS
      }
    }
    adBreak = {
      duration: adDur,
      podFilledDuration: filled,
      podLength,
      podPosition,
      remainingS,
      rollType,
    }
  }
  return { adBreak, liveSequence: firstLive === undefined ? liveSequence : firstLive, segments }
}
