import type { VideoDetail } from "@goodttv/contratos"
import {
  chooseVolume,
  chosenVolume,
  crossesVodThreshold,
  deferVodLink,
  fragmentLoader,
  MIN_PROGRESS_S,
  pageStorage,
  prefetchedVodMaster,
  resumeAt,
  saveVodProgress,
  type VodMaster,
  vodPlayback,
  vodProgress,
  writeStored,
} from "@goodttv/interfaz"
import Hls, { FetchLoader } from "hls.js"
import { type RefObject, useCallback, useEffect, useRef, useState } from "react"
import { automaticLevel, BANDWIDTH_KEY, levelFor, startEstimate, vodRequest } from "./vod-start"

// El reproductor de un VOD (VOD-1): hls.js sobre la lista maestra de usher, que no lleva anuncios. Para que arranque y
// salte rápido:
//   - empieza en la calidad que aguantó la conexión la última vez, no en la más baja (abrEwmaDefaultEstimate);
//   - carga progresiva (como el directo, tanto en MPEG-TS como en fMP4): cada trozo de 10 s, ~8 MB a 1080p60, se ve mientras llega;
//   - por delante, como mucho 60 s (un VOD no se queda sin datos como un directo), y por detrás, 30.
// Reanuda donde se dejó (vod-progress.ts) y guarda por dónde va cada 5 s, al pausar, al saltar y al ocultarse.

const SAVE_MS = 5000
// Cuánto puede empezar el búfer después del punto pedido para llevar ahí el vídeo sin esperar a hls.js (s).
const START_SLACK_S = 0.25
// Hasta cuándo se intenta llevar el vídeo al punto pedido al abrir (ms).
const PLACE_MS = 15_000

// La lista maestra ya descargada (vod-cache.ts, al ver el canal o pasar el ratón por el vídeo), como URL data: para que
// hls.js no la pida otra vez: solo si es de esa URL y sus variantes son URL completas, porque hls.js resuelve las
// relativas con la de la lista, que sería la data:.
export const masterSource = (url: string, master: VodMaster | undefined): string => {
  if (master === undefined || master.url !== url) return url
  const uris = master.text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"))
  if (uris.length === 0 || !uris.every((line) => line.trim().startsWith("https://"))) return url
  try {
    return `data:application/vnd.apple.mpegurl;base64,${btoa(master.text)}`
  } catch {
    return url // btoa solo admite Latin-1; una lista de Twitch no lleva otra cosa
  }
}

export type VodPhase = "loading" | "ready" | "error" | "unavailable"

export type VodState = {
  readonly phase: VodPhase
  readonly playing: boolean
  readonly muted: boolean
  readonly time: number // s
  readonly duration: number // s
  readonly buffered: number // hasta dónde hay datos, s
  readonly rate: number
  readonly qualities: readonly { readonly index: number; readonly label: string }[]
  readonly quality: number // -1: automática
  readonly playingLevel: number // la que suena
  readonly resumedFrom: number | null // s, si se reanudó donde se dejó
}

const INITIAL: VodState = {
  buffered: 0,
  duration: 0,
  muted: false,
  phase: "loading",
  playing: false,
  playingLevel: -1,
  quality: -1,
  qualities: [],
  rate: 1,
  resumedFrom: null,
  time: 0,
}

const qualityOf = (level: { height: number; frameRate: number }) =>
  `${level.height}p${Math.round(level.frameRate)}`

const clampTime = (time: number, duration: number): number =>
  Math.min(Math.max(0, time), duration > 0 ? Math.max(0, duration - 0.5) : Infinity)

export const useVodPlayer = (
  container: RefObject<HTMLElement | null>,
  id: string | null,
  video: VideoDetail | null,
  // Para saltar a un segundo al abrir (desde otra parte de la interfaz); si no, donde se dejó.
  startOverride: number | null = null,
  // false: no guarda por dónde va (al retroceder un directo, DVR-1: no es un vídeo a medias).
  track = true,
  // La calidad elegida en el directo del que se viene al retroceder («1280x720@60»; null: automática): el VOD empieza
  // en ella y se queda, como si se eligiera en su menú. Quien bajó la calidad del directo no la vuelve a ver en 1080p.
  liveQuality: string | null = null,
) => {
  const [state, setState] = useState<VodState>(INITIAL)
  const element = useRef<HTMLVideoElement | null>(null)
  const hls = useRef<Hls | null>(null)
  const cancelResume = useRef<(() => void) | null>(null)
  // La barra ya puede tener la duración por la ficha mientras se sincroniza el historial
  // o llega la primera lista de medios. El último salto elegido manda sobre la reanudación.
  const pendingSeek = useRef<{ id: string; to: number } | null>(null)
  // Abrir desde el principio no borra lo visto si la ficha confirma un avance
  // mientras se reproduce. Se conserva al reintentar, hasta un salto o el mínimo.
  const waitForMinimum = useRef(true)
  const videoRef = useRef<VideoDetail | null>(video)
  // Entre reintentos puede cambiar el orden de las variantes. null como elección es Auto,
  // distinto de no haber tocado el menú y seguir con la calidad heredada del directo.
  const choice = useRef<{ id: string; selected: string | null } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const previous = useRef<{
    id: string
    attempt: number
    at: number
    saved: number | null
    fromLink: boolean
  } | null>(null)
  const [pictureInPicture, setPictureInPicture] = useState(false)
  const patch = useCallback((next: Partial<VodState>) => {
    setState((current) => ({ ...current, ...next }))
  }, [])

  // Al pasar de un vídeo a otro, la limpieza del anterior necesita todavía su ficha para guardar el progreso.
  // Se cambia aquí, después de la limpieza, y solo si es del vídeo que se está abriendo.
  useEffect(() => {
    videoRef.current = video?.id === id ? video : null
    if (video?.id === id && video.seconds > 0) {
      setState((current) =>
        current.duration > 0 ? current : { ...current, duration: video.seconds },
      )
    }
  }, [id, video])

  useEffect(() => {
    if (choice.current?.id !== id) choice.current = null
    if (pendingSeek.current?.id !== id) pendingSeek.current = null
    const host = container.current
    if (host === null || id === null) {
      element.current = null
      previous.current = null
      setState({ ...INITIAL, muted: chosenVolume().muted })
      return undefined
    }
    let active = true
    // Al reintentar manda el punto del corte, incluso si se llegó por un enlace con otro segundo.
    const last = previous.current
    const retry = last?.id === id && last.attempt !== attempt ? last : null
    const manual = pendingSeek.current?.to
    if (!retry || manual !== undefined) waitForMinimum.current = manual === undefined
    pendingSeek.current = null
    const automatic = retry?.at ?? startOverride ?? resumeAt(id)
    let start = manual ?? automatic
    let fromLink = manual === undefined && (retry ? retry.fromLink : startOverride !== null)
    // Como el anterior (otro vídeo, un reintento) o, el primero, con lo que eligió la persona en otra pantalla: el
    // directo del que se viene al retroceder, por ejemplo.
    const sound = element.current ?? chosenVolume()
    setState({
      ...INITIAL,
      duration: videoRef.current?.id === id ? videoRef.current.seconds : 0,
      muted: sound.muted,
      resumedFrom:
        manual === undefined && retry === null && startOverride === null && start > 0
          ? start
          : null,
      time: start,
    })
    const media = document.createElement("video")
    media.className = "player__media"
    media.autoplay = true
    media.playsInline = true
    media.muted = sound.muted
    media.volume = sound.volume
    media.playbackRate = element.current?.playbackRate ?? 1
    element.current = media
    host.replaceChildren(media)

    // Solo si ha cambiado desde lo último que guardó esta pestaña: una pestaña pausada que se cierra no debe pisar lo
    // que otra ha avanzado con el mismo vídeo.
    // Abrirlo sin verlo no guarda la posición automática. Un salto de la persona mientras
    // esperaba la sincronización sí se guarda, en cuanto se haya visto el punto elegido.
    // Si falló la carga, un salto ya pedido puede seguir sin haberse visto ni guardado.
    // Al abrir desde cero aún no hay un punto guardado por esta visita.
    // Si después se elige volver a cero, ese salto sí puede quitar la marca de visto.
    const reference = (time: number) => (time < 1 ? null : time)
    let lastSaved = retry ? retry.saved : reference(automatic)
    let firstFrame: number | null = null
    let unconfirmed: { at: number; now: number } | null = null
    let placed = start === 0
    // Un enlace puede pedir un segundo que no existe. Solo la lista no basta para
    // distinguirlo de una descarga incompleta. Consultar la ficha al guardar y al
    // reintentar, porque puede llegar después de la primera imagen.
    const atPosition = () => placed || media.currentTime >= start - START_SLACK_S
    const maxLength = () => {
      if (
        !track ||
        !fromLink ||
        firstFrame === null ||
        !(media.duration > 0 && start >= media.duration)
      )
        return 0
      return Math.min(start, media.duration + (player?.latestLevelDetails?.targetduration ?? 0))
    }
    const pastEnd = () => {
      const detail = videoRef.current
      return detail?.id === id && detail.seconds > 0 && detail.seconds <= maxLength()
    }
    // A los otros dispositivos (la sincronización, D57), al ritmo de la reproducción mientras suena (urgent: false) y
    // enseguida al pausar, ocultarse o dejarlo: es cuando se va a seguir en otro.
    const store = (urgent: boolean): void => {
      const detail = videoRef.current
      if (!active || firstFrame === null || !track || media.readyState === 0) return
      // Puede sonar un instante anterior mientras hls.js coloca el vídeo. Cerrar entonces
      // no debe llevarse ese punto al historial ni a los otros dispositivos.
      const at = media.currentTime
      if (!atPosition()) {
        if (!pastEnd()) {
          // La ficha puede llegar después de salir de esta vista. La fecha es la
          // de la pausa, aunque al cerrar se vuelva a avisar de la misma posición.
          const maxSeconds = maxLength()
          if (!detail && maxSeconds > 0 && Math.abs(at - (unconfirmed?.at ?? firstFrame)) >= 1) {
            unconfirmed = deferVodLink(id, {
              at,
              now: Date.now(),
              duration: media.duration,
              maxSeconds,
            })
          }
          return
        }
        // El enlace era imposible. Contar desde la primera imagen real, sin
        // confundirla con un salto manual ni arrastrarla al reintentar una lista corta.
        lastSaved = reference(firstFrame)
      }
      placed = true
      if (waitForMinimum.current && at < MIN_PROGRESS_S) return
      waitForMinimum.current = false
      const when = unconfirmed && Math.abs(unconfirmed.at - at) < 1 ? unconfirmed.now : undefined
      unconfirmed = null
      if (
        lastSaved === null ||
        Math.abs(at - lastSaved) >= 1 ||
        (urgent && crossesVodThreshold(lastSaved, at, media.duration))
      ) {
        lastSaved = at
        if (when === undefined || (vodProgress(id)?.updatedAt ?? 0) < when)
          saveVodProgress(detail?.id === id ? detail : id, at, media.duration, undefined, when)
      }
      // También sin nada nuevo que guardar: una pausa justo después de guardar adelanta lo que iba a salir al minuto.
      window.api.sync?.changed(urgent)
    }
    const save = (): void => store(true)
    const saver = setInterval(() => {
      if (!media.paused) store(false)
    }, SAVE_MS)
    const onHidden = (): void => {
      if (document.visibilityState === "hidden") save()
    }
    document.addEventListener("visibilitychange", onHidden)
    addEventListener("pagehide", save)
    media.addEventListener("pause", () => {
      save()
      if (active) patch({ playing: false })
    })
    media.addEventListener("seeked", () => store(media.paused))
    media.addEventListener("playing", () => {
      if (!active) return
      firstFrame ??= media.currentTime
      patch({ phase: "ready", playing: true })
    })
    media.addEventListener("ended", () => {
      save()
      if (active) patch({ playing: false })
    })
    media.addEventListener("volumechange", () => active && patch({ muted: media.muted }))
    setPictureInPicture(false) // un <video> nuevo
    media.addEventListener("enterpictureinpicture", () => active && setPictureInPicture(true))
    media.addEventListener("leavepictureinpicture", () => active && setPictureInPicture(false))
    media.addEventListener("ratechange", () => active && patch({ rate: media.playbackRate }))
    media.addEventListener("timeupdate", () => {
      if (!active) return
      const ranges = media.buffered
      let buffered = media.currentTime
      for (let index = 0; index < ranges.length; index++) {
        if (ranges.start(index) <= media.currentTime + 0.5)
          buffered = Math.max(buffered, ranges.end(index))
      }
      patch({ buffered, time: media.currentTime })
    })
    media.addEventListener("durationchange", () => {
      if (active && Number.isFinite(media.duration)) patch({ duration: media.duration })
    })
    media.addEventListener(
      "loadedmetadata",
      () => {
        if (!active || pendingSeek.current === null) return
        cancelResume.current?.()
        media.currentTime = clampTime(pendingSeek.current.to, media.duration)
        pendingSeek.current = null
        patch({ time: media.currentTime })
      },
      { once: true },
    )

    let player: Hls | undefined
    Promise.all([vodPlayback(id), prefetchedVodMaster(id)])
      .then(([url, master]) => {
        if (!active) return
        if (pendingSeek.current !== null) {
          start = pendingSeek.current.to
          fromLink = false
          pendingSeek.current = null
          placed = start === 0
        }
        const source = masterSource(url, master)
        const request = vodRequest(!track && source !== url ? master : undefined, start)
        player = new Hls({
          abrEwmaDefaultEstimate: startEstimate(),
          abrEwmaFastVoD: 1.5,
          abrEwmaSlowVoD: 3.0,
          backBufferLength: 30,
          // Sin subtítulos ni metadatos: hls.js crearía pistas data: que la CSP bloquea.
          enableCEA708Captions: false,
          enableDateRangeMetadataCues: false,
          enableEmsgMetadataCues: false,
          enableID3MetadataCues: false,
          enableWebVTT: false,
          fetchSetup: request,
          loader: FetchLoader,
          maxBufferLength: 60,
          maxMaxBufferLength: 60,
          progressive: true,
          renderTextTracksNatively: false,
          startFragPrefetch: true,
          startPosition: start,
          testBandwidth: false,
        })
        // Con poca red los 128 KiB de hls.js tardan en llegar. Entregar el vídeo en bloques de
        // 32 KiB hasta tener datos para avanzar. En los fragmentos siguientes, el tamaño normal.
        player.config.fLoader = fragmentLoader(player, () =>
          media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !media.buffered.length
            ? 32 * 1024
            : 0,
        )
        hls.current = player
        player.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
          if (!active) return
          // hls.js, por su cuenta, solo empieza en una calidad cuyo primer trozo (10 s en los VOD) baje en 4 s, y con
          // la carga progresiva se ve antes: se empieza en la mejor que cabe en lo medido (con margen), y luego el ABR.
          const best = automaticLevel(data.levels)
          if (best >= 0 && player !== undefined) player.startLevel = best
          const savedChoice = choice.current
          const chosen = savedChoice
            ? data.levels.findIndex((level) => qualityOf(level) === savedChoice.selected)
            : liveQuality === null
              ? -1
              : levelFor(data.levels, liveQuality)
          if (savedChoice && chosen < 0) savedChoice.selected = null
          if (chosen >= 0 && player !== undefined) {
            // También como la de arranque: si no, hls.js pide antes la lista de la que empezaría por su cuenta.
            player.startLevel = chosen
            player.currentLevel = chosen
            patch({ quality: chosen })
          }
          patch({
            qualities: data.levels
              .map((level, index) => ({
                index,
                label: level.name || (level.height > 0 ? `${level.height}p` : "Audio"),
                height: level.height,
              }))
              .filter((level) => level.height > 0)
              .sort((a, b) => b.height - a.height)
              .map(({ index, label }) => ({ index, label })),
          })
          media.play().catch(() => undefined)
        })
        // A veces llega una lista de solo unos segundos para una grabación larga. No
        // aceptar que el reproductor recorte la reanudación a su final. Un enlace con
        // un segundo arbitrario puede apuntar fuera del vídeo y no es una reanudación.
        if (track) {
          let repeated = false
          player.on(Hls.Events.LEVEL_LOADED, (_event, { details }) => {
            if (!active || firstFrame !== null) return
            const seek = pendingSeek.current
            if (seek === null && (placed || fromLink)) return
            if ((seek?.to ?? start) <= details.totalduration + details.targetduration) return
            player?.stopLoad()
            if (repeated) {
              patch({ phase: "error", playing: false })
              return
            }
            repeated = true
            player?.loadSource(source)
          })
        }
        // Saltar ya al tener la duración: así el navegador decodifica hacia el punto pedido mientras llega
        // el resto del fragmento. Si está en el primer trozo, esperar al búfer dejaría ver y oír el principio.
        // Si el navegador ya está saltando (Zen), volver a intentarlo en cuanto el búfer cubra el destino:
        // hls.js espera al trozo entero y, si el vídeo sigue saltando, ni siquiera lo intenta.
        if (start > 0) {
          const onMetadata = (): void => {
            if (!active || media.seeking || media.currentTime >= start || start >= media.duration)
              return
            const fragments = player?.latestLevelDetails?.fragments
            // En el límite entre trozos, el búfer puede empezar unas centésimas después. Saltar antes
            // dejaría el vídeo en un hueco hasta que hls.js lo detectara. En ese caso lo coloca place().
            if (
              fragments?.some(
                (part) => part.start > 0 && Math.abs(start - part.start) <= START_SLACK_S,
              )
            )
              return
            // En el primer trozo Chrome puede pintar el fotograma cero de fMP4 incluso antes de «playing».
            if (start < (fragments?.[0]?.end ?? 0)) {
              media.style.visibility = "hidden"
              const show = (): void => {
                media.style.visibility = ""
              }
              media.addEventListener("seeked", show, { once: true })
              media.addEventListener("playing", show, { once: true })
            }
            media.currentTime = start
          }
          media.addEventListener("loadedmetadata", onMetadata, { once: true })
          const place = (): void => {
            if (media.currentTime >= start - START_SLACK_S) {
              stopPlacing()
              return
            }
            if (media.seeking) return // al acabar ese salto (seeked)
            const ranges = media.buffered
            for (let index = 0; index < ranges.length; index++) {
              const from = Math.max(start, ranges.start(index))
              if (from - start <= START_SLACK_S && ranges.end(index) >= from + 0.5) {
                media.currentTime = from
                stopPlacing()
                return
              }
            }
          }
          const giveUp = setTimeout(() => stopPlacing(), PLACE_MS)
          const stopPlacing = (): void => {
            clearTimeout(giveUp)
            media.removeEventListener("loadedmetadata", onMetadata)
            player?.off(Hls.Events.BUFFER_APPENDED, place)
            media.removeEventListener("seeked", place)
          }
          cancelResume.current = () => {
            placed = true
            cancelResume.current = null
            stopPlacing()
          }
          player.on(Hls.Events.BUFFER_APPENDED, place)
          media.addEventListener("seeked", place)
        }
        player.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
          if (active) patch({ playingLevel: data.level })
        })
        player.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal || !active) return
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            player?.recoverMediaError()
            return
          }
          // usher contesta 403 a los VOD solo para suscriptores.
          const forbidden = data.response?.code === 403
          patch({ phase: forbidden ? "unavailable" : "error", playing: false })
        })
        player.attachMedia(media)
        player.loadSource(source)
      })
      .catch(() => {
        if (active) patch({ phase: "error" })
      })

    return () => {
      save()
      const positioned = atPosition() || pastEnd()
      previous.current = {
        id,
        attempt,
        at: pendingSeek.current?.to ?? (positioned ? media.currentTime : start),
        saved: lastSaved,
        fromLink: fromLink && pendingSeek.current === null && !positioned,
      }
      pendingSeek.current = null
      active = false
      cancelResume.current?.()
      clearInterval(saver)
      document.removeEventListener("visibilitychange", onHidden)
      removeEventListener("pagehide", save)
      const measured = player?.bandwidthEstimate
      if (measured !== undefined && Number.isFinite(measured) && measured > 0) {
        writeStored(BANDWIDTH_KEY, String(Math.round(measured)), pageStorage())
      }
      player?.destroy()
      hls.current = null
      media.pause()
      media.removeAttribute("src")
      media.load()
      host.replaceChildren()
    }
  }, [attempt, container, id, liveQuality, patch, startOverride, track])

  const toggle = useCallback(() => {
    const media = element.current
    if (media?.paused === true) media.play().catch(() => undefined)
    else media?.pause()
  }, [])
  const seek = useCallback(
    (to: number) => {
      waitForMinimum.current = false
      const media = element.current
      if (media === null || media.readyState === 0) {
        const target = id ?? video?.id
        if (target === undefined) return
        const time = clampTime(to, state.duration || video?.seconds || 0)
        pendingSeek.current = { id: target, to: time }
        patch({ resumedFrom: null, time })
        return
      }
      // Al elegir otro punto, el búfer del anterior ya no debe devolvernos allí.
      cancelResume.current?.()
      const end = Number.isFinite(media.duration) ? media.duration : state.duration
      media.currentTime = clampTime(to, end)
      patch({ time: media.currentTime })
    },
    [id, patch, state.duration, video],
  )
  const skip = useCallback(
    (seconds: number) => {
      const media = element.current
      const from = media?.readyState ? media.currentTime : (pendingSeek.current?.to ?? state.time)
      seek(from + seconds)
    },
    [seek, state.time],
  )
  const setRate = useCallback((rate: number) => {
    const media = element.current
    if (media !== null) media.playbackRate = rate
  }, [])
  const setQuality = useCallback(
    (index: number) => {
      const player = hls.current
      if (player === null || id === null) return
      const level = player.levels[index]
      choice.current = { id, selected: level ? qualityOf(level) : null }
      // currentLevel cambia ya, vaciando lo que hay por delante; nextLevel esperaría al siguiente trozo (10 s).
      player.currentLevel = index
      patch({ quality: index })
    },
    [id, patch],
  )
  // Los controles ya están visibles mientras se espera la sincronización, antes de crear el vídeo.
  const applyVolume = useCallback(
    (volume: number, muted: boolean) => {
      const media = element.current
      if (media !== null) {
        media.volume = volume
        media.muted = muted
      }
      chooseVolume({ muted, volume })
      patch({ muted })
    },
    [patch],
  )
  const toggleMuted = useCallback(() => {
    const sound = element.current ?? chosenVolume()
    applyVolume(sound.volume, !sound.muted)
  }, [applyVolume])
  const setVolume = useCallback(
    (volume: number) => {
      const sound = element.current ?? chosenVolume()
      applyVolume(Math.min(1, Math.max(0, volume)), volume <= 0 && sound.muted)
    },
    [applyVolume],
  )
  const retry = useCallback(() => {
    if (id === null) return
    vodPlayback(id, true).catch(() => undefined)
    setAttempt((value) => value + 1)
  }, [id])
  // Imagen en imagen, como en el directo (useHlsPlayer).
  const togglePictureInPicture = useCallback(() => {
    const media = element.current
    if (media === null) return
    if (document.pictureInPictureElement === media)
      void document.exitPictureInPicture().catch(() => undefined)
    else void media.requestPictureInPicture?.().catch(() => undefined)
  }, [])

  return {
    retry,
    seek,
    setQuality,
    setRate,
    setVolume,
    skip,
    state,
    toggle,
    toggleMuted,
    togglePictureInPicture,
    pictureInPicture,
  }
}
