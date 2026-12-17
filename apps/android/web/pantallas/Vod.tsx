import type { Preferences, VideoDetail } from "@goodttv/contratos"
import {
  constrainedConnection,
  formatAgo,
  formatClock,
  formatViewers,
  idiomaActual,
  networkInfo,
  t,
  useLiveReturn,
  useReplayChat,
  useResumedNotice,
  useStoryboard,
  useVodDetail,
} from "@goodttv/interfaz"
import {
  ArrowCounterClockwiseIcon,
  ArrowLeftIcon,
  ChatTextIcon,
  CornersInIcon,
  CornersOutIcon,
  XIcon,
} from "@phosphor-icons/react"
import { useCallback, useEffect, useRef, useState } from "react"
import { android } from "../api"
import { BarraTiempo } from "./BarraTiempo"
import { Chat } from "./Chat"
import { Avatar } from "./comun"
import {
  AvisoReconexion,
  Centro,
  Hoja,
  Opciones,
  type Pestana,
  Pestanas,
  useChatHorizontal,
  useDespierto,
  useHorizontal,
} from "./controles"
import {
  recibirFichaVod,
  seguirVod,
  useDeslizarParaVolver,
  useMandos,
  useMedia3Vod,
} from "./media3"
import { atras, navigate, routeHash } from "./rutas"
import { ChannelVideos } from "./Videos"

// Un VOD (VOD-1): como un canal, con el vídeo arriba y, en horizontal, a pantalla completa. Encima, la barra para
// moverse por él (con sus miniaturas al arrastrar), pausa con 10 s a cada lado, la velocidad y la calidad; debajo, la
// ficha (su foto y su nombre llevan al canal) y, en pestañas, el chat del vídeo a la par de la imagen y los demás vídeos
// del canal, con este marcado: un VOD no es un callejón. Reanuda donde se dejó y lo dice al sonar, con la opción de volver
// al principio. Retrocediendo un directo (DVR-1, «live»), sin guardar por dónde va y con «Ir al directo».

const VELOCIDADES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const
const prepararVuelta = (canal: string, modo: string) => android.canalPrecalentar(canal, modo, true)
const velocidadDe = (valor: number): string => valor.toLocaleString(idiomaActual())

type Props = {
  readonly at?: number | undefined // DVR-1: desde este segundo del VOD de la emisión en curso
  readonly id: string
  readonly live?: string | undefined // DVR-1: el canal al que se vuelve
  readonly preferences: Preferences
}

export const Vod = ({ at, id, live, preferences }: Props) => {
  const stage = useRef<HTMLDivElement>(null)
  const pantalla = useRef<HTMLDivElement>(null)
  const player = useMedia3Vod(id, at ?? null, stage)
  const { estado, reanudado } = player

  // Los datos del vídeo (título, canal, miniaturas, chat), a la vez que su lista (useMedia3Vod). Retrocediendo un
  // directo, ya pedidos al ver el canal (vod-cache.ts).
  // Retroceder un directo cuenta para los minutos del canal, pero no para el historial.
  useEffect(() => seguirVod(id, live === undefined), [id, live])
  const { load: loaded, retry: reintentarDatos } = useVodDetail(id, recibirFichaVod)
  const video = loaded.kind === "ready" ? loaded.video : null
  // En los mandos del sistema, el título del vídeo y su canal, con su foto. Solo los de este: al pasar de un VOD a otro,
  // el primer render ya trae el id nuevo con los datos del anterior.
  const deEste = video?.id === id ? video : null
  useMandos(
    `vod/${id}`,
    deEste === null ? "" : deEste.title || t("Sin título"),
    deEste?.owner.displayName ?? "",
    deEste?.owner.avatar ?? undefined,
  )

  const storyboard = useStoryboard(video)

  // DVR-1: «Ir al directo» vuelve al canal, sin dejar este VOD en el historial (Atrás, a donde se estaba antes).
  const { latencyMode } = preferences
  const goLive = useCallback(() => {
    if (live !== undefined) navigate({ login: live, view: "channel" }, true)
  }, [live])
  useLiveReturn(live, latencyMode, { prepare: prepararVuelta })

  const horizontal = useHorizontal()
  const [chatHorizontal, setChatHorizontal] = useChatHorizontal()
  const [pestana, setPestana] = useState<Pestana>(preferences.chatVisible ? "chat" : "videos")
  const chatVisible = horizontal ? chatHorizontal : pestana === "chat"
  // En datos móviles la WebView puede seguir indicando 10 Mb/s incluso con menos de 2.
  // Media3 ya trae margen al empezar y «Más vídeos» solo se pide si se abre su pestaña.
  const loading = estado.fase === "cargando"
  const chat = useReplayChat(
    deEste?.id,
    deEste?.owner.id,
    estado.posicion,
    chatVisible,
    loading && (constrainedConnection() || networkInfo()?.type === "cellular")
      ? { loading }
      : undefined,
  )

  const { despertar, despierto, dormir } = useDespierto()
  const [hoja, setHoja] = useState<"velocidad" | "calidad" | null>(null)
  const [arrastrando, setArrastrando] = useState(false)
  const reproduciendo = estado.fase === "reproduciendo"
  const playing = reproduciendo && !estado.pausado
  const showControls = despierto || !playing || hoja !== null || arrastrando

  // Reanudado: lo dice unos segundos cuando ya suena, con la opción de volver al principio.
  const [reanudadoVisible, quitarReanudado] = useResumedNotice(reanudado, playing)

  const duracion = estado.duracion ?? video?.seconds ?? 0
  const { irA, saltar } = player
  // Retrocediendo un directo, avanzar más allá de lo grabado lleva al directo.
  const saltarA = (segundos: number): void => {
    if (segundos > 0 && live !== undefined && estado.posicion + segundos >= duracion - 1) goLive()
    else saltar(segundos)
    despertar()
  }
  const toggleChat = (): void => {
    if (horizontal) setChatHorizontal(!chatHorizontal)
    else setPestana(chatVisible ? "videos" : "chat")
    despertar()
  }
  const back = (): void => {
    if (horizontal) android.canalPantallaCompleta(false)
    else atras()
  }
  useDeslizarParaVolver(stage, pantalla, back, true)
  const twitchUrl = `https://www.twitch.tv/videos/${id}`
  const calidad = estado.calidad ?? (estado.sonando === null ? "Auto" : `Auto (${estado.sonando})`)

  return (
    <div className={`pantalla canal${chatVisible ? "" : " canal--sin-chat"}`} ref={pantalla}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: tocar el vídeo muestra u oculta los controles, que son botones. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem; sin teclado en el teléfono. */}
      <div
        className="escenario"
        onClick={() => {
          if (showControls && playing) dormir()
          else despertar()
        }}
        ref={stage}
      >
        {estado.fase === "cargando" ||
        (estado.fase !== "reproduciendo" && loaded.kind === "loading") ||
        (reproduciendo && estado.esperando && !estado.pausado && !showControls) ? (
          <div aria-label={t("Cargando")} className="girando" role="status" />
        ) : estado.fase === "reconectando" || estado.fase === "sin-red" ? (
          <AvisoReconexion fase={estado.fase} />
        ) : estado.fase === "error" ||
          estado.fase === "solo-suscriptores" ||
          loaded.kind === "missing" ? (
          <div className="escenario__aviso" role="alert">
            <p>
              {loaded.kind === "missing"
                ? t("Este vídeo ya no existe o no se puede ver.")
                : estado.fase === "solo-suscriptores"
                  ? t("Este vídeo es solo para suscriptores.")
                  : t("No se pudo reproducir el vídeo.")}
            </p>
            <span className="botones">
              {estado.fase === "error" || loaded.kind === "error" ? (
                <button
                  className="boton boton--principal"
                  onClick={(event) => {
                    event.stopPropagation()
                    if (loaded.kind === "error") reintentarDatos()
                    if (estado.fase === "error") player.reintentar()
                  }}
                  type="button"
                >
                  {t("Reintentar")}
                </button>
              ) : null}
              {loaded.kind === "missing" ? null : (
                <a className="boton" href={twitchUrl}>
                  {t("Abrir en twitch.tv")}
                </a>
              )}
            </span>
          </div>
        ) : null}
        {reanudadoVisible && reanudado !== null ? (
          <div className="reanudado" role="status">
            <span className="reanudado__texto">
              {t("Sigues donde lo dejaste ({clock}).", { clock: formatClock(reanudado) })}
              <button
                className="reanudado__principio"
                onClick={(event) => {
                  event.stopPropagation()
                  quitarReanudado()
                  irA(0)
                }}
                type="button"
              >
                <ArrowCounterClockwiseIcon aria-hidden="true" /> {t("Volver al principio")}
              </button>
            </span>
            <button
              aria-label={t("Cerrar")}
              className="reanudado__cerrar"
              onClick={(event) => {
                event.stopPropagation()
                quitarReanudado()
              }}
              type="button"
            >
              <XIcon aria-hidden="true" />
            </button>
          </div>
        ) : null}
        <div
          className={`controles${showControls ? "" : " controles--ocultos"}`}
          inert={!showControls}
        >
          <div className="controles__fila">
            <button
              aria-label={t("Volver")}
              className="boton-icono boton-icono--claro"
              onClick={(event) => {
                event.stopPropagation()
                back()
              }}
              type="button"
            >
              <ArrowLeftIcon />
            </button>
            {horizontal && video !== null ? (
              <FichaEncima video={video} />
            ) : (
              <span className="controles__hueco" />
            )}
            {/* Arriba, porque abajo no cabe con la velocidad y la calidad. */}
            {live === undefined ? null : (
              <button
                className="al-directo"
                onClick={(event) => {
                  event.stopPropagation()
                  goLive()
                }}
                type="button"
              >
                <i aria-hidden="true" /> {t("Ir al directo")}
              </button>
            )}
          </div>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: solo evita que un toque entre botones oculte los controles. */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem. */}
          <div
            className="controles__fila controles__fila--centro"
            onClick={(event) => event.stopPropagation()}
          >
            {reproduciendo ? (
              <Centro
                esperando={estado.esperando && !estado.pausado}
                onPausa={() => {
                  player.pausar(!estado.pausado)
                  despertar()
                }}
                onSaltar={saltarA}
                pausado={estado.pausado}
              />
            ) : null}
          </div>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: ídem. */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem. */}
          <div className="controles__pie" onClick={(event) => event.stopPropagation()}>
            {reproduciendo ? (
              <BarraTiempo
                bufer={estado.bufer}
                duracion={duracion}
                onArrastrar={(on) => {
                  setArrastrando(on)
                  if (!on) despertar()
                }}
                onSaltar={irA}
                posicion={estado.posicion}
                storyboard={storyboard}
              />
            ) : null}
            <div className="controles__fila">
              {reproduciendo ? (
                <span className="reloj">
                  {formatClock(estado.posicion)} / {formatClock(duracion)}
                </span>
              ) : null}
              <span className="controles__hueco" />
              {reproduciendo ? (
                <button
                  aria-label={t("Velocidad")}
                  className="ajuste-video"
                  onClick={() => setHoja("velocidad")}
                  type="button"
                >
                  {`${velocidadDe(estado.velocidad)}×`}
                </button>
              ) : null}
              {estado.calidades.length > 0 ? (
                <button
                  aria-label={t("Calidad")}
                  className="ajuste-video"
                  onClick={() => setHoja("calidad")}
                  type="button"
                >
                  {calidad}
                </button>
              ) : null}
              <button
                aria-label={chatVisible ? t("Ocultar el chat") : t("Mostrar el chat")}
                aria-pressed={chatVisible}
                className="boton-icono boton-icono--claro boton-icono--chat"
                onClick={toggleChat}
                type="button"
              >
                <ChatTextIcon />
              </button>
              <button
                aria-label={
                  horizontal ? t("Salir de la pantalla completa") : t("Pantalla completa")
                }
                className="boton-icono boton-icono--claro"
                onClick={() => {
                  android.canalPantallaCompleta(!horizontal)
                  despertar()
                }}
                type="button"
              >
                {horizontal ? <CornersInIcon /> : <CornersOutIcon />}
              </button>
            </div>
          </div>
        </div>
      </div>
      <div className="canal__lado">
        {loaded.kind === "error" && reproduciendo ? (
          <div className="ficha" role="status">
            {t("No se pudieron cargar los datos del vídeo.")}
            <button type="button" className="boton" onClick={reintentarDatos}>
              {t("Reintentar")}
            </button>
          </div>
        ) : null}
        {horizontal || video === null ? null : <Ficha video={video} />}
        {horizontal || video === null ? null : (
          <Pestanas elegida={pestana} onElegir={setPestana} videos={t("Más vídeos")} />
        )}
        {chatVisible ? (
          <Chat chat={chat} replay scale={preferences.chatScale} writing="no" />
        ) : horizontal || video === null ? null : (
          <div className="canal__videos">
            <ChannelVideos current={video.id} login={video.owner.login} />
          </div>
        )}
      </div>
      {hoja === "velocidad" ? (
        <Hoja onClose={() => setHoja(null)} titulo={t("Velocidad")}>
          <Opciones
            elegida={estado.velocidad}
            onElegir={(valor) => {
              player.velocidad(valor)
              setHoja(null)
            }}
            opciones={VELOCIDADES.map((valor) => ({
              nombre: valor === 1 ? "Normal" : `${velocidadDe(valor)}×`,
              valor,
            }))}
          />
        </Hoja>
      ) : hoja === "calidad" ? (
        <Hoja onClose={() => setHoja(null)} titulo={t("Calidad")}>
          <Opciones
            elegida={estado.calidad}
            onElegir={(valor) => {
              player.calidad(valor)
              setHoja(null)
            }}
            opciones={[
              {
                nombre:
                  estado.sonando === null
                    ? t("Automática")
                    : t("Automática ({sonando})", { sonando: estado.sonando }),
                valor: null,
              },
              ...estado.calidades.map((nombre) => ({ nombre, valor: nombre })),
            ]}
          />
        </Hoja>
      ) : null}
    </div>
  )
}

// La ficha del VOD: su foto y su nombre llevan al canal (con sus demás vídeos y, si está en directo, el directo).
const Ficha = ({ video }: { readonly video: VideoDetail }) => (
  <section className="ficha">
    <a
      aria-label={t("Ir al canal de {displayName}", { displayName: video.owner.displayName })}
      href={routeHash({ login: video.owner.login, view: "channel" })}
    >
      <Avatar
        className="avatar avatar--ficha"
        name={video.owner.displayName}
        url={video.owner.avatar ?? undefined}
      />
    </a>
    <div className="ficha__texto">
      <h1>
        <a href={routeHash({ login: video.owner.login, view: "channel" })}>
          {video.owner.displayName}
        </a>
      </h1>
      <p className="ficha__titulo">{video.title || t("Sin título")}</p>
      <p className="ficha__datos">
        {[
          video.category,
          formatAgo(video.createdAt),
          t("{n} visualizaciones", { n: formatViewers(video.views) }),
        ]
          .filter((each) => each !== null && each !== "")
          .join(" · ")}
      </p>
    </div>
  </section>
)

// En horizontal, encima del vídeo con los controles, como la del canal.
const FichaEncima = ({ video }: { readonly video: VideoDetail }) => (
  <div className="encima">
    <Avatar
      className="avatar avatar--encima"
      name={video.owner.displayName}
      url={video.owner.avatar ?? undefined}
    />
    <div className="encima__texto">
      <p>
        <b>{video.owner.displayName}</b>
        <span className="encima__datos"> · {formatAgo(video.createdAt)}</span>
      </p>
      <p className="encima__titulo">{video.title || t("Sin título")}</p>
    </div>
  </div>
)
