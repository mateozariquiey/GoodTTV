import type { Preferences } from "@goodttv/contratos"
import {
  archiveMoment,
  type Channel,
  chatDelayOf,
  formatClock,
  formatUptime,
  formatViewers,
  liveBar,
  t,
  useBehind,
  useChannelDetails,
  useChannelNeighbors,
  useChat,
  useFollowing,
  useIdioma,
  useLiveArchive,
  usePageVisible,
  usePins,
  useRecentChannel,
  useVisiblePlayback,
} from "@goodttv/interfaz"
import {
  ArrowLeftIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChatTextIcon,
  CornersInIcon,
  CornersOutIcon,
  HeartIcon,
  PushPinIcon,
  UserIcon,
} from "@phosphor-icons/react"
import { memo, useCallback, useEffect, useRef, useState } from "react"
import { android } from "../api"
import { BarraTiempo } from "./BarraTiempo"
import { Chat, type Escritura } from "./Chat"
import { Avatar } from "./comun"
import {
  AvisoReconexion,
  Centro,
  type Pestana,
  Pestanas,
  useChatHorizontal,
  useDespierto,
  useHorizontal,
} from "./controles"
import { precargarCanales } from "./Inicio"
import { type EstadoMedia3, useDeslizarParaVolver, useMandos, useMedia3 } from "./media3"
import { atras, navigate } from "./rutas"
import { ChannelVideos } from "./Videos"

const prepararArchivo = (lista: string): void => android.vodPrecalentar(lista)

// Un canal. En vertical, el vídeo arriba y debajo la ficha y, en pestañas, el chat y sus vídeos (COL-2); en horizontal,
// el vídeo a pantalla completa y, si se pide, el chat al lado (estilos.css). Sin directo, el vídeo deja sitio a una
// franja con el aviso, y salen los vídeos. El vídeo es Media3, debajo de la página (media3.ts): aquí solo se le reserva
// el sitio, transparente, y se pintan encima los controles. Girar el teléfono solo recoloca: nada se vuelve a montar.
// Como en la app de Twitch, el botón de pantalla completa gira a horizontal (la app lo hace aunque el giro automático
// esté bloqueado) y, en horizontal, el chat empieza oculto; la flecha y Atrás vuelven a vertical.
// Retroceder el directo (DVR-1), como en la extensión: con el VOD que graba la emisión, la barra va desde que empezó.
// Lo que cabe en la lista del empalme (~100 s), los 10 s y la barra lo recorren en el mismo reproductor (la app no
// acelera ni vuelve sola al directo); más atrás, o al reanudar tras más de un minuto en pausa, se abre ese VOD en ese
// momento, con «Ir al directo» para volver.

// Retroceder menos que esto no lleva al VOD (que va unos segundos por detrás del directo); reanudar tras una pausa más
// larga sigue donde se pausó, en el VOD, en vez de seguir en el directo cada vez más atrás.
const DVR_MIN_BACK_S = 15
const DVR_PAUSE_MS = 60_000

type Props = {
  readonly canChat: boolean // la cuenta tiene permiso para escribir en el chat
  readonly channel: Channel
  readonly lineup: readonly Channel[] // la lista de la que salió: las flechas la recorren
  readonly onStep: (channel: Channel) => void
  readonly preferences: Preferences
  readonly preferencesLoaded: boolean // hasta leer el modo guardado, no se abre el canal
  readonly signedIn: boolean
}

export const Canal = ({
  canChat,
  channel,
  lineup,
  onStep,
  preferences,
  preferencesLoaded,
  signedIn,
}: Props) => {
  const stage = useRef<HTMLDivElement>(null)
  const pantalla = useRef<HTMLDivElement>(null)
  const player = useMedia3(channel.login, preferences.latencyMode, stage, preferencesLoaded)
  const { estado, latency } = player

  // Abierto por su nombre (la dirección, o «Abrir el canal» de la búsqueda), se completan sus datos como en la extensión
  // (channel-details.ts, en @goodttv/interfaz).
  const details = useChannelDetails(channel, signedIn)
  // En los mandos del sistema, el canal con su foto y el título del directo.
  useMandos(
    `canal/${details.login}`,
    details.displayName,
    details.title ?? t("En directo"),
    details.profileImageUrl,
  )
  // A recientes al abrirlo, y otra vez cuando se completan sus datos.
  useRecentChannel(details, estado.fase === "reproduciendo" && !estado.pausado)

  // Cuánto va por detrás de un espectador normal de Twitch; el chat se retrasa lo mismo, para ir a la par de la imagen
  // (como en la extensión; comprobarlo es AND-4). Mientras no se sabe, el chat espera.
  const behind = useBehind(latency)
  const { fase } = estado
  const enDirecto = fase === "reproduciendo"
  // SEG-1: si sigues el canal. Se aplaza solo mientras carga el vídeo para no competir con el primer fragmento en 3G/4G,
  // pero sí consulta en cuanto reproduce o termina sin vídeo (p. ej. canal apagado).
  const following = useFollowing(details.userId, signedIn && fase !== "cargando")
  const chatDelay = useCallback(
    () => chatDelayOf(latency.current, fase !== "sin-directo" && fase !== "error"),
    [latency, fase],
  )

  // DVR-1: la emisión en curso y el VOD que la graba (live-archive.ts). Sin VOD público, solo se retrocede lo que cabe en
  // la lista. Si se ha cambiado de canal o se ha ocultado la app mientras llegaba la URL, no descargar las listas.
  const visible = useVisiblePlayback(channel.login, enDirecto)
  const rewind = useLiveArchive(
    channel.login,
    enDirecto ? "ready" : fase === "sin-directo" ? "offline" : "loading",
    visible,
    prepararArchivo,
  )
  const { archive } = rewind
  // Un momento de la emisión (ms, en hora real), en el VOD. Sin dejar el canal en el historial: retroceder es seguir
  // viendo lo mismo, y Atrás vuelve a donde se estaba antes.
  const openRewind = useCallback(
    (wallMs: number) => {
      const moment = archiveMoment(archive, wallMs)
      if (moment !== null) navigate({ ...moment, live: channel.login, view: "vod" }, true)
    },
    [archive, channel.login],
  )
  // Lo que se ve, en hora real (ms): ahora, menos la latencia. En pausa, la latencia crece a la par: no cambia.
  const shownAt = useCallback((): number => Date.now() - (latency.current ?? 0) * 1000, [latency])
  const canRewind = archive?.archiveId != null
  const { alDirecto, pausar, saltar } = player
  // Los 10 s: dentro de la lista, al momento; más atrás, en el VOD de la emisión (sin él, hasta el principio de la
  // lista). Hacia delante, solo tras retroceder, y como mucho hasta donde se iba.
  // Tras una pausa larga la lista está parada (frenarPausaLarga, en Reproductor.kt): todo, en el VOD.
  const skip = (seconds: number): void => {
    if (estado.frenado && canRewind) openRewind(shownAt() + seconds * 1000)
    else if (seconds > 0) {
      if (estado.retrocedido) saltar(seconds)
    } else if (-seconds <= player.atras.current || !canRewind) saltar(seconds)
    else openRewind(shownAt() + seconds * 1000)
  }
  // Pausar es retroceder: al reanudar tras más de un minuto, sigue donde se pausó, en el VOD. La pausa la lleva la app
  // (estado.pausa): vale también si se pausó en la esquina o en el PiP. Reanudar desde ellas sigue en el directo, donde
  // quepa.
  const togglePausa = (): void => {
    const pausada = estado.pausa
    if (
      estado.pausado &&
      pausada !== null &&
      (pausada.fuera || Date.now() - pausada.desde > DVR_PAUSE_MS) &&
      canRewind
    )
      openRewind(pausada.imagen)
    else pausar(!estado.pausado)
  }
  // La barra del directo: desde que empezó la emisión hasta ahora; lo que se ve, la latencia antes de ahora.
  const dvr = liveBar(rewind, latency.current, enDirecto)

  // En vertical, el chat o los vídeos, en pestañas: se empieza en el chat salvo que la preferencia lo oculte (Cuenta) o el
  // canal no esté en directo, y elegir la otra no cambia la preferencia (es mirar sus vídeos, no ocultar el chat). En
  // horizontal, el chat empieza oculto y se muestra con su botón (lo elegido se recuerda: useChatHorizontal). Mientras
  // se vea en uno de los dos, se sigue leyendo, también al girar.
  const horizontal = useHorizontal()
  const [chatHorizontal, setChatHorizontal] = useChatHorizontal()
  const [pestana, setPestana] = useState<Pestana>(preferences.chatVisible ? "chat" : "videos")
  const chatPreferido = useRef(preferences.chatVisible)
  chatPreferido.current = preferences.chatVisible
  // Otro canal (las flechas), como lo prefiere la persona.
  useEffect(() => setPestana(chatPreferido.current ? "chat" : "videos"), [channel.login])
  const sinDirecto = fase === "sin-directo"
  useEffect(() => {
    if (sinDirecto) setPestana("videos")
  }, [sinDirecto])
  const chatVisible = horizontal ? chatHorizontal : pestana === "chat"

  // Los controles: al tocar el vídeo salen y se ocultan solos; siempre a la vista si no está reproduciendo.
  const { despertar, despierto, dormir } = useDespierto()
  const [arrastrando, setArrastrando] = useState(false)
  const playing = enDirecto && !estado.pausado
  const showControls = despierto || !playing || arrastrando
  const toggleChat = (): void => {
    if (horizontal) setChatHorizontal(!chatHorizontal)
    else setPestana(chatVisible ? "videos" : "chat")
    despertar()
  }
  const { previous: anterior, next: siguiente } = useChannelNeighbors(
    lineup,
    channel.login,
    visible,
    precargarCanales,
  )

  // La flecha: en horizontal, a vertical (como Atrás, MainActivity); en vertical, fuera del canal (sigue en la esquina).
  const back = (): void => {
    if (horizontal) android.canalPantallaCompleta(false)
    else atras()
  }
  const franja = sinDirecto && !horizontal
  useDeslizarParaVolver(stage, pantalla, back, !sinDirecto)

  return (
    <div className={`pantalla canal${chatVisible ? "" : " canal--sin-chat"}`} ref={pantalla}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: tocar el vídeo muestra u oculta los controles, que son botones. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem; sin teclado en el teléfono. */}
      <div
        className={`escenario${franja ? " escenario--franja" : ""}`}
        onClick={() => {
          if (showControls && playing) dormir()
          else despertar()
        }}
        ref={stage}
      >
        {franja ? (
          <div className="franja">
            <button
              aria-label={t("Volver")}
              className="boton-icono"
              onClick={(event) => {
                event.stopPropagation()
                atras()
              }}
              type="button"
            >
              <ArrowLeftIcon />
            </button>
            <p role="status">
              {details.displayName}{" "}
              {t("no está en directo ahora. Sus emisiones anteriores, debajo.")}
            </p>
          </div>
        ) : (
          <>
            <Aviso
              channel={details}
              estado={estado}
              onRetry={player.reintentar}
              showControls={showControls}
            />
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
                {horizontal ? <FichaEncima channel={details} /> : null}
              </div>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: solo evita que un toque entre botones oculte los controles. */}
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem. */}
              <div
                className="controles__fila controles__fila--centro"
                onClick={(event) => event.stopPropagation()}
              >
                {anterior === undefined ? (
                  <span className="controles__lado" />
                ) : (
                  <button
                    aria-label={t("Canal anterior: {displayName}", {
                      displayName: anterior.displayName,
                    })}
                    className="boton-icono boton-icono--claro boton-icono--lado"
                    onClick={() => {
                      onStep(anterior)
                      despertar()
                    }}
                    data-live-login={anterior.login}
                    type="button"
                  >
                    <CaretLeftIcon weight="bold" />
                  </button>
                )}
                {enDirecto ? (
                  <Centro
                    adelante={estado.retrocedido}
                    esperando={estado.esperando && !estado.pausado}
                    onPausa={() => {
                      togglePausa()
                      despertar()
                    }}
                    onSaltar={(seconds) => {
                      skip(seconds)
                      despertar()
                    }}
                    pausado={estado.pausado}
                  />
                ) : null}
                {siguiente === undefined ? (
                  <span className="controles__lado" />
                ) : (
                  <button
                    aria-label={t("Canal siguiente: {displayName}", {
                      displayName: siguiente.displayName,
                    })}
                    className="boton-icono boton-icono--claro boton-icono--lado"
                    onClick={() => {
                      onStep(siguiente)
                      despertar()
                    }}
                    data-live-login={siguiente.login}
                    type="button"
                  >
                    <CaretRightIcon weight="bold" />
                  </button>
                )}
              </div>
              {/* biome-ignore lint/a11y/noStaticElementInteractions: ídem. */}
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: ídem. */}
              <div className="controles__pie" onClick={(event) => event.stopPropagation()}>
                {dvr === null ? null : (
                  <BarraTiempo
                    bufer={dvr.duration}
                    duracion={dvr.duration}
                    etiqueta={(at) =>
                      dvr.duration - at < DVR_MIN_BACK_S
                        ? t("En directo")
                        : `−${formatClock(dvr.duration - at)}`
                    }
                    onArrastrar={(on) => {
                      setArrastrando(on)
                      if (!on) despertar()
                    }}
                    onSaltar={(to) => {
                      // Como en la extensión: dentro de la lista, sin salir del directo (hacia delante, como mucho
                      // hasta donde se iba); más atrás, salvo cerca del final, al VOD.
                      const delta = to - dvr.position
                      if (estado.frenado) {
                        if (dvr.duration - to < DVR_MIN_BACK_S) alDirecto()
                        else openRewind(dvr.start + to * 1000)
                      } else if (delta >= 0 || -delta <= player.atras.current) saltar(delta)
                      else if (dvr.duration - to >= DVR_MIN_BACK_S)
                        openRewind(dvr.start + to * 1000)
                    }}
                    posicion={dvr.position}
                    storyboard={null}
                  />
                )}
                <div className="controles__fila">
                  {enDirecto && estado.retrocedido ? (
                    <button
                      className="al-directo"
                      onClick={() => {
                        alDirecto()
                        despertar()
                      }}
                      type="button"
                    >
                      <i aria-hidden="true" /> {t("Ir al directo")}
                    </button>
                  ) : enDirecto ? (
                    <span className="en-directo en-directo--claro">
                      <i aria-hidden="true" /> {t("En directo")}
                    </span>
                  ) : null}
                  {enDirecto && !estado.retrocedido && behind !== null && behind >= 1 ? (
                    <span className="por-detras">
                      {behind} {t("s por detrás")}
                    </span>
                  ) : null}
                  <span className="controles__hueco" />
                  {estado.calidad === null ? null : (
                    <span className="calidad">{estado.calidad}</span>
                  )}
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
          </>
        )}
      </div>
      <div className="canal__lado">
        {horizontal ? null : <Ficha channel={details} following={following} live={enDirecto} />}
        {horizontal ? null : (
          <Pestanas elegida={pestana} onElegir={setPestana} videos={t("Vídeos")} />
        )}
        <CanalChat
          broadcasterId={signedIn ? details.userId : undefined}
          canChat={canChat}
          delay={chatDelay}
          reading={pestana === "chat" || chatHorizontal}
          scale={preferences.chatScale}
          signedIn={signedIn}
          visible={chatVisible}
        />
        {chatVisible || horizontal ? null : (
          <div className="canal__videos">
            <ChannelVideos login={channel.login} />
          </div>
        )}
      </div>
    </div>
  )
}

// El chat, aparte del resto del canal: cada lote de mensajes (unas 10 veces por segundo en un chat con mucho movimiento)
// solo vuelve a pintar el chat, no el vídeo, los controles ni la ficha (como en la extensión). reading: se lee aunque no
// se vea en esta orientación, para no perderlo al girar.
const CanalChat = memo(
  ({
    broadcasterId,
    canChat,
    delay,
    reading,
    scale,
    signedIn,
    visible,
  }: {
    readonly broadcasterId: string | undefined
    readonly canChat: boolean
    readonly delay: () => number | null
    readonly reading: boolean
    readonly scale: Preferences["chatScale"]
    readonly signedIn: boolean
    readonly visible: boolean
  }) => {
    useIdioma() // con memo no se vuelve a pintar solo al cambiar el idioma
    // Con la pantalla apagada (o la app al fondo) el directo sigue sonando, pero el chat no lo lee nadie: se
    // desconecta y vuelve al encenderla, como el de una pestaña oculta en la extensión.
    const pageVisible = usePageVisible()
    const chat = useChat(broadcasterId, reading, delay, pageVisible)
    const writing: Escritura =
      !signedIn || chat.send === undefined ? "no" : canChat ? "si" : "vincular"
    return visible ? <Chat chat={chat} scale={scale} writing={writing} /> : null
  },
)

const FijarCanal = ({ login }: { readonly login: string }) => {
  const { logins, setPinned } = usePins()
  const fijado = logins.includes(login)
  return (
    <button
      aria-label={fijado ? t("Desfijar canal") : t("Fijar canal")}
      aria-pressed={fijado}
      className="boton-icono fijar"
      onClick={(event) => {
        event.stopPropagation()
        setPinned(login, !fijado)
      }}
      type="button"
    >
      <PushPinIcon aria-hidden="true" weight={fijado ? "fill" : "regular"} />
    </button>
  )
}

// following: si la cuenta lo sigue (SEG-1; null mientras no se sabe o sin cuenta). Seguir y dejar de seguir, en
// twitch.tv (D24): el enlace sale de la app (Paginas.kt).
const Ficha = ({
  channel,
  following,
  live,
}: {
  readonly channel: Channel
  readonly following: boolean | null
  readonly live: boolean
}) => (
  <section className="ficha">
    <Avatar
      className={`avatar avatar--ficha${live ? " avatar--vivo" : ""}`}
      name={channel.displayName}
      url={channel.profileImageUrl}
    />
    <div className="ficha__texto">
      <h1>{channel.displayName}</h1>
      {channel.title === undefined ? null : <p className="ficha__titulo">{channel.title}</p>}
      <p className="ficha__datos">
        {channel.category === undefined || channel.category === "" ? null : (
          <span>{channel.category}</span>
        )}
        {channel.viewerCount === undefined ? null : (
          <span className="ficha__espectadores">
            <UserIcon aria-label={t("Espectadores")} />
            {formatViewers(channel.viewerCount)}
          </span>
        )}
        {channel.startedAt === undefined ? null : (
          <span title={t("Tiempo en directo")}>{formatUptime(channel.startedAt)}</span>
        )}
      </p>
    </div>
    <FijarCanal login={channel.login} />
    {following === null ? null : (
      <a
        className={`seguir${following ? " seguir--si" : ""}`}
        href={`https://www.twitch.tv/${channel.login}`}
      >
        <HeartIcon aria-hidden="true" size={18} weight={following ? "fill" : "regular"} />
        <span>{following ? t("Siguiendo") : t("Seguir")}</span>
      </a>
    )}
  </section>
)

// En horizontal, la ficha va encima del vídeo, con los controles (sale al tocar y se oculta con ellos), como en la app de
// Twitch: así no le quita sitio al chat.
const FichaEncima = ({ channel }: { readonly channel: Channel }) => (
  <div className="encima">
    <Avatar
      className="avatar avatar--encima"
      name={channel.displayName}
      url={channel.profileImageUrl}
    />
    <div className="encima__texto">
      <p>
        <b>{channel.displayName}</b>
        <span className="encima__datos">
          {channel.category === undefined || channel.category === ""
            ? null
            : ` · ${channel.category}`}
          {channel.viewerCount === undefined
            ? null
            : ` · ${t("{n} espectadores", { n: formatViewers(channel.viewerCount) })}`}
        </span>
      </p>
      {channel.title === undefined ? null : <p className="encima__titulo">{channel.title}</p>}
    </div>
    <FijarCanal login={channel.login} />
  </div>
)

// Lo que tapa el vídeo cuando no hay nada que ver: cargando, sin directo (en horizontal; en vertical, la franja) y los
// fallos. Esperando datos con los controles a la vista, gira la pausa (Centro); con ellos ocultos, aquí.
const Aviso = ({
  channel,
  estado,
  onRetry,
  showControls,
}: {
  readonly channel: Channel
  readonly estado: EstadoMedia3
  readonly onRetry: () => void
  readonly showControls: boolean
}) => {
  const { fase } = estado
  if (fase === "cargando" && estado.esperaAnuncio !== null) {
    return (
      <div className="escenario__aviso" role="status">
        <div aria-hidden="true" className="girando girando--centro" />
        <p>
          {estado.esperaAnuncio > 0
            ? t("Twitch está poniendo un anuncio, quedan unos {n} s", { n: estado.esperaAnuncio })
            : t("Esperando a que termine el anuncio de Twitch…")}
        </p>
      </div>
    )
  }
  if (
    fase === "cargando" ||
    (fase === "reproduciendo" && estado.esperando && !estado.pausado && !showControls)
  ) {
    return <div aria-label={t("Cargando")} className="girando" role="status" />
  }
  if (fase === "reconectando" || fase === "sin-red") return <AvisoReconexion fase={fase} />
  if (fase === "reproduciendo") return null
  return (
    <div className="escenario__aviso" role="alert">
      {fase === "sin-directo" ? (
        <>
          <p>
            {channel.displayName} {t("no está en directo ahora.")}
          </p>
          <button
            className="boton"
            onClick={(event) => {
              event.stopPropagation()
              atras()
            }}
            type="button"
          >
            {t("Volver")}
          </button>
        </>
      ) : (
        <>
          <p>{t("No se pudo preparar el directo sin anuncios.")}</p>
          <button
            className="boton boton--principal"
            onClick={(event) => {
              event.stopPropagation()
              onRetry()
            }}
            type="button"
          >
            {t("Reintentar")}
          </button>
        </>
      )}
    </div>
  )
}
