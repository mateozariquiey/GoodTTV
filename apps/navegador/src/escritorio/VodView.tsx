import type { LatencyMode, PreferencesPatch } from "@goodttv/contratos"
import {
  chosenLiveQuality,
  constrainedConnection,
  formatAgo,
  formatClock,
  formatViewers,
  prefetchVodMaster,
  t,
  useLiveReturn,
  useReplayChat,
  useResumedNotice,
  useStoryboard,
  useSyncSettled,
  useVodDetail,
  useWatchTime,
} from "@goodttv/interfaz"
import {
  ArrowCounterClockwiseIcon,
  ArrowSquareOutIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "@phosphor-icons/react"
import { useCallback, useEffect, useRef, useState } from "react"
import { Avatar } from "./Avatar"
import { ChatPanel } from "./ChatPanel"
import { useFullscreen } from "./fullscreen"
import { PictureInPictureButton } from "./PictureInPictureButton"
import {
  ChatButton,
  ControlsMenu,
  FullscreenButton,
  TheaterButton,
  useControlsAwake,
  usePlayerSurface,
  useSurfaceClicks,
  useVolume,
  VolumeControl,
} from "./PlayerControls"
import { navigate, routeHash } from "./routes"
import { SeekBar } from "./SeekBar"
import { SKIP_S, SkipButton } from "./SkipButton"
import { contextOf, sideArrowsFree } from "./shortcuts"
import { useVodPlayer } from "./useVodPlayer"
import { ChannelVideos } from "./Videos"
import { usePageSeen } from "./visibilidad"

// Un VOD (VOD-1): como un canal en directo, con la barra para moverse por el vídeo (con sus miniaturas al pasar el
// ratón), la velocidad, la calidad y el chat del vídeo a la par de la imagen. Reanuda donde se dejó y lo dice al sonar, con
// la opción de volver al principio. Atajos como en YouTube: Espacio o K, J y L o ← → (10 s), 0-9 (a ese décimo),
// M, F, T y C.

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const

type Props = {
  // DVR-1: retrocediendo el directo de este canal, desde este segundo del VOD de la emisión en curso.
  readonly at?: number | undefined
  readonly hueco: number
  readonly live?: string | undefined
  readonly latencyMode: LatencyMode
  readonly chatVisible: boolean
  readonly id: string
  readonly onPreferences: (patch: PreferencesPatch) => void
  readonly onTheater: (on: boolean) => void
  readonly scale: "large" | "normal"
  readonly theater: boolean
}

export const VodView = ({
  at,
  chatVisible,
  hueco,
  id,
  latencyMode,
  live,
  onPreferences,
  onTheater,
  scale,
  theater,
}: Props) => {
  const { load: loaded, retry: retryDetail } = useVodDetail(id)
  const video = loaded.kind === "ready" && loaded.video.id === id ? loaded.video : null
  const surface = usePlayerSurface(id)
  // A pantalla completa va la vista: solo el vídeo o, en modo teatro, también el chat (desktop.css).
  const view = useRef<HTMLDivElement>(null)
  // Retrocediendo un directo: desde el segundo pedido, y sin guardarlo como vídeo a medias.
  // Al retroceder un directo, en la calidad elegida en él (si no es la automática).
  const liveQuality = live === undefined ? null : chosenLiveQuality()
  // Cada pestaña suena por su cuenta (D48). Abierta sin verse, espera a que se mire (visibilidad.ts).
  const seen = usePageSeen()
  // Donde se dejó, también si fue en otro dispositivo: espera, con un plazo corto, a la ronda de la sincronización que
  // esté en curso (D57). Con un segundo explícito, también al retroceder un directo, ya se sabe dónde empezar.
  const settled = useSyncSettled(at === undefined && live === undefined ? id : null)
  // Mientras esperamos el progreso solo hace falta la lista, nunca un fragmento en una posición provisional.
  // Al abrirlo desde una tarjeta o retroceder un directo, suele estar pedida ya.
  const available = loaded.kind !== "missing"
  const waiting = !settled
  useEffect(() => {
    if (available && seen && waiting) prefetchVodMaster(id)
  }, [available, id, seen, waiting])
  // hls.js solo necesita el id. La ficha (y con ella el chat) puede llegar después.
  const player = useVodPlayer(
    surface,
    seen && available && !waiting ? id : null,
    video,
    at ?? null,
    live === undefined,
    liveQuality,
  )
  const goLive = useCallback(() => {
    if (live !== undefined) navigate({ login: live, view: "channel" })
  }, [live])
  useLiveReturn(live, latencyMode, { hueco })
  const { state } = player
  // Ver sus VOD también cuenta para ordenar tus seguidos por los que más ves.
  useWatchTime(video?.owner.login, state.playing)

  const storyboard = useStoryboard(video)

  const onWindowChat = useCallback(
    (on: boolean) => onPreferences({ chatVisible: on }),
    [onPreferences],
  )
  const { chatShown, fullscreen, toggleChat, toggleFullscreen } = useFullscreen(
    view,
    chatVisible,
    onWindowChat,
  )
  const limited = constrainedConnection()
  const loading = state.phase === "loading"
  const ahead = state.buffered - state.time
  const chat = useReplayChat(
    video?.id,
    video?.owner.id,
    state.time,
    chatShown,
    limited && (loading || (state.phase === "ready" && state.duration - state.time > 5))
      ? { ahead, loading }
      : undefined,
  )

  // Controles a la vista al mover el ratón, y siempre en pausa o con un menú abierto (PlayerControls.tsx).
  const { awake, sleep, wake } = useControlsAwake()
  const [menu, setMenu] = useState<"rate" | "quality" | null>(null)
  const showControls = awake || !state.playing || menu !== null

  // Reanudado: lo dice unos segundos cuando ya suena, con la opción de volver al principio.
  const [resumedShown, hideResumed] = useResumedNotice(state.resumedFrom, state.playing)

  const { setVolume, toggleMuted, toggle, skip, seek } = player
  const [volume, changeVolume] = useVolume(setVolume)

  // Un clic pausa; dos, pantalla completa.
  const surfaceClicks = useSurfaceClicks(toggle, toggleFullscreen)

  const duration = state.duration > 0 ? state.duration : (video?.seconds ?? 0)
  // Retrocediendo un directo, avanzar más allá de lo grabado lleva al directo.
  const skipBy = useCallback(
    (seconds: number) => {
      if (duration > 0 && seconds > 0 && live !== undefined && state.time + seconds >= duration - 1)
        goLive()
      else skip(seconds)
    },
    [duration, goLive, live, skip, state.time],
  )
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const context = contextOf(event.target)
      if (context.typing) return
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
      if ((key === " " && !context.onControl) || key === "k") toggle()
      else if (key === "j" || (key === "ArrowLeft" && sideArrowsFree(context))) skipBy(-SKIP_S)
      else if (key === "l" || (key === "ArrowRight" && sideArrowsFree(context))) skipBy(SKIP_S)
      else if (key === "m") toggleMuted()
      else if (key === "f") toggleFullscreen()
      // El modo teatro es de la ventana: a pantalla completa, T no hace nada (ChannelView).
      else if (key === "t" && !fullscreen) onTheater(!theater)
      else if (key === "c") toggleChat()
      else if (/^[0-9]$/.test(key)) seek((duration * Number(key)) / 10)
      else if (key === "Home") seek(0)
      else if (key === "End" && live !== undefined) goLive()
      else return
      event.preventDefault()
      wake()
    }
    addEventListener("keydown", onKey)
    return () => removeEventListener("keydown", onKey)
  }, [
    duration,
    fullscreen,
    goLive,
    live,
    onTheater,
    seek,
    skipBy,
    theater,
    toggle,
    toggleChat,
    toggleFullscreen,
    toggleMuted,
    wake,
  ])

  if (loaded.kind === "missing") {
    return (
      <div className="vod-missing">
        <p>{t("Este vídeo ya no existe o no se puede ver.")}</p>
      </div>
    )
  }

  const quality =
    state.quality === -1
      ? `Auto${state.playingLevel >= 0 ? ` (${state.qualities.find((each) => each.index === state.playingLevel)?.label ?? ""})` : ""}`
      : (state.qualities.find((each) => each.index === state.quality)?.label ?? "Auto")
  const twitchUrl = `https://www.twitch.tv/videos/${id}`
  return (
    <div className={`watch${chatShown ? " watch--chat" : ""}`} ref={view}>
      <div className="watch__main">
        <div
          className={`stage${showControls ? "" : " stage--idle"}`}
          onPointerLeave={sleep}
          onPointerMove={wake}
        >
          {/* biome-ignore lint/a11y/noStaticElementInteractions: clic y doble clic en el vídeo son atajos del ratón; con el teclado, Espacio y F. */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem. */}
          <div
            className="stage__surface"
            onClick={surfaceClicks.onClick}
            onDoubleClick={surfaceClicks.onDoubleClick}
            ref={surface}
          />
          {state.phase === "loading" ? (
            <div aria-label={t("Cargando")} className="spinner" role="status" />
          ) : state.phase === "error" || state.phase === "unavailable" ? (
            <div className="stage__notice" role="alert">
              <p>
                {state.phase === "unavailable"
                  ? t("Este vídeo es solo para suscriptores.")
                  : t("No se pudo reproducir el vídeo.")}
              </p>
              <span className="stage__actions">
                {state.phase === "error" ? (
                  <button className="button button--primary" onClick={player.retry} type="button">
                    {t("Reintentar")}
                  </button>
                ) : null}
                <a className="button" href={twitchUrl} rel="noreferrer" target="_blank">
                  {t("Abrir en twitch.tv")}
                </a>
              </span>
            </div>
          ) : null}
          {resumedShown && state.resumedFrom !== null ? (
            <div className="resumed" role="status">
              {t("Sigues donde lo dejaste ({clock}).", { clock: formatClock(state.resumedFrom) })}
              <button
                className="resumed__restart"
                onClick={() => {
                  hideResumed()
                  seek(0)
                }}
                type="button"
              >
                <ArrowCounterClockwiseIcon aria-hidden="true" /> {t("Volver al principio")}
              </button>
              <button
                aria-label={t("Cerrar")}
                className="resumed__close"
                onClick={hideResumed}
                type="button"
              >
                <XIcon aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <div
            className="controls controls--seek controls--vod"
            role="toolbar"
            aria-label={t("Controles del vídeo")}
          >
            <SeekBar
              buffered={state.buffered}
              duration={duration}
              onSeek={(to) => {
                // Retrocediendo un directo, llegar al final de lo grabado (→ en la barra, o arrastrarla hasta él) lleva
                // al directo, como los 10 s.
                if (duration > 0 && live !== undefined && to >= duration - 1) goLive()
                else seek(to)
                wake()
              }}
              storyboard={storyboard}
              time={state.time}
            />
            <div className="controls__row">
              <div className="controls__group">
                <button
                  aria-label={state.playing ? t("Pausa") : t("Reproducir")}
                  className="icon-button icon-button--light"
                  onClick={toggle}
                  title={state.playing ? t("Pausa (Espacio o K)") : t("Reproducir (Espacio o K)")}
                  type="button"
                >
                  {state.playing ? <PauseIcon weight="fill" /> : <PlayIcon weight="fill" />}
                </button>
                <SkipButton forward={false} onSkip={() => skipBy(-SKIP_S)} />
                <SkipButton forward onSkip={() => skipBy(SKIP_S)} />
                <VolumeControl
                  muted={state.muted}
                  onToggleMuted={toggleMuted}
                  onVolume={changeVolume}
                  volume={volume}
                />
                <span className="clock">
                  {formatClock(state.time)} / {formatClock(duration)}
                </span>
                {live === undefined ? null : (
                  <button
                    className="go-live"
                    onClick={goLive}
                    title={t("Volver al directo, con el retraso de tu modo (Fin)")}
                    type="button"
                  >
                    <i aria-hidden="true" /> {t("Ir al directo")}
                  </button>
                )}
              </div>
              <div className="controls__group">
                <ControlsMenu
                  label={state.rate === 1 ? "1×" : `${state.rate}×`}
                  onToggle={(open) => setMenu(open ? "rate" : null)}
                  open={menu === "rate"}
                  title={t("Velocidad")}
                >
                  {RATES.map((rate) => (
                    <button
                      aria-checked={rate === state.rate}
                      key={rate}
                      onClick={() => {
                        player.setRate(rate)
                        setMenu(null)
                      }}
                      role="menuitemradio"
                      type="button"
                    >
                      {rate === 1 ? "Normal" : `${rate}×`}
                    </button>
                  ))}
                </ControlsMenu>
                {state.qualities.length > 0 ? (
                  <ControlsMenu
                    label={quality}
                    onToggle={(open) => setMenu(open ? "quality" : null)}
                    open={menu === "quality"}
                    title={t("Calidad")}
                  >
                    {[{ index: -1, label: "Auto" }, ...state.qualities].map((each) => (
                      <button
                        aria-checked={each.index === state.quality}
                        key={each.index}
                        onClick={() => {
                          player.setQuality(each.index)
                          setMenu(null)
                        }}
                        role="menuitemradio"
                        type="button"
                      >
                        {each.label}
                      </button>
                    ))}
                  </ControlsMenu>
                ) : null}
                <ChatButton onToggle={toggleChat} shown={chatShown} />
                <PictureInPictureButton
                  active={player.pictureInPicture}
                  onToggle={player.togglePictureInPicture}
                />
                <TheaterButton fullscreen={fullscreen} onTheater={onTheater} theater={theater} />
                <FullscreenButton fullscreen={fullscreen} onToggle={toggleFullscreen} />
              </div>
            </div>
          </div>
        </div>
        {loaded.kind === "error" ? (
          <div className="channel-info" role="status">
            {t("No se pudieron cargar los datos del vídeo.")}
            <button className="button" onClick={retryDetail} type="button">
              {t("Reintentar")}
            </button>
          </div>
        ) : null}
        {video === null ? null : (
          <>
            <section className="channel-info">
              <a
                aria-label={t("Ir al canal de {displayName}", {
                  displayName: video.owner.displayName,
                })}
                className="channel-info__avatar"
                href={routeHash({ login: video.owner.login, view: "channel" })}
                title={t("Ir al canal")}
              >
                <Avatar
                  className="avatar avatar--large"
                  size={56}
                  name={video.owner.displayName}
                  url={video.owner.avatar ?? undefined}
                />
              </a>
              <div className="channel-info__text">
                <h1>
                  <a
                    className="channel-info__link"
                    href={routeHash({ login: video.owner.login, view: "channel" })}
                  >
                    {video.owner.displayName}
                  </a>
                </h1>
                <p className="channel-info__title">{video.title || t("Sin título")}</p>
                <p className="channel-info__meta">
                  {[
                    video.category,
                    formatAgo(video.createdAt),
                    t("{n} visualizaciones", { n: formatViewers(video.views) }),
                  ]
                    .filter((each) => each !== null && each !== "")
                    .join(" · ")}
                </p>
              </div>
              <div className="channel-info__stats">
                <a
                  aria-label={t("Abrir en twitch.tv")}
                  className="icon-button"
                  href={twitchUrl}
                  rel="noreferrer"
                  target="_blank"
                  title={t("Abrir en twitch.tv")}
                >
                  <ArrowSquareOutIcon aria-hidden="true" />
                </a>
              </div>
            </section>
            {/* Los demás vídeos del canal, para no tener que volver a él a buscarlos. */}
            {limited && loading ? null : (
              <ChannelVideos
                current={video.id}
                login={video.owner.login}
                offline={false}
                title={t("Más vídeos de {displayName}", { displayName: video.owner.displayName })}
              />
            )}
          </>
        )}
      </div>
      {chatShown ? <ChatPanel chat={chat} replay scale={scale} writing="no" /> : null}
    </div>
  )
}
