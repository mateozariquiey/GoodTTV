import type { LatencyMode } from "@goodttv/contratos"
import {
  type Channel,
  channelToShow,
  lineupOf,
  PinSaveNotice,
  useAppStatus,
  useAuth,
  useFollowedOrder,
  useHome,
  useHomeChannels,
  useIdioma,
  useOpeningPrewarm,
  usePageVisible,
  usePreferences,
  useRefreshOnReturnHome,
  useRefreshWhileVisible,
  useSyncedVersion,
} from "@goodttv/interfaz"
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { android } from "../api"
import { Busqueda } from "./Busqueda"
import { Canal } from "./Canal"
import { Categoria, Categorias } from "./Categorias"
import { Cuenta } from "./Cuenta"
import { Inicio } from "./Inicio"
import { rutaDelVod } from "./media3"
import { aInicio, navigate, routeHash, useRoute } from "./rutas"
import { precalentarVideo } from "./Videos"
import { Vod } from "./Vod"

// GoodTTV en el teléfono: Inicio, la búsqueda, las categorías, el canal, los VOD y la cuenta, según la dirección (rutas.ts), sin barra
// de pestañas. Reutiliza de @goodttv/interfaz los datos y el chat; las pantallas son propias, para el dedo (las de la
// TV van con mando y las de la extensión, con ratón). Inicio no se desmonta: las demás pantallas van encima, y al
// volver está donde se dejó. El canal o el VOD que se deja sigue en una esquina (lo pinta la app, MainActivity.kt), y
// desde allí se vuelve a él.

type Mini =
  | { readonly accion: "ampliar"; readonly canal: string }
  | { readonly accion: "ampliar"; readonly vod: string }
  | { readonly accion: "cerrar" }

const REFRESH_MS = 120_000 // como Inicio en la TV y la extensión

const prewarmInApp = (login: string, mode: LatencyMode): void =>
  android.canalPrecalentar(login, mode, false)

// Un solo gesto para los enlaces, los vídeos y las flechas. Al soltar ya sabemos si fue un toque, antes
// del clic que cambia de pantalla. Un arrastre que vuelve al origen o un segundo dedo también lo anulan.
const usePrecalentarAlTocar = (mode: LatencyMode | undefined) => {
  const start = useRef<PointerEvent | null>(null)
  const cancel = () => {
    start.current = null
  }
  const check = ({ nativeEvent: e }: ReactPointerEvent) => {
    const down = start.current
    if (
      down &&
      (e.pointerId !== down.pointerId ||
        Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= 10)
    )
      cancel()
  }
  return {
    onContextMenuCapture: cancel,
    onPointerCancelCapture: cancel,
    onPointerDownCapture: ({ nativeEvent: e }: ReactPointerEvent) => {
      start.current = e.isPrimary && e.button === 0 ? e : null
    },
    onPointerMoveCapture: check,
    onPointerUpCapture: (event: ReactPointerEvent) => {
      check(event)
      const down = start.current
      cancel()
      if (
        !down ||
        document.hidden ||
        !(down.target instanceof Element) ||
        !(event.target instanceof Element)
      )
        return
      const link = down.target.closest<HTMLElement>("[data-live-login], [data-vod-id]")
      if (!link?.contains(event.target)) return
      const login = link.dataset["liveLogin"]
      const id = link.dataset["vodId"]
      if (login && mode) android.canalPrecalentar(login, mode, false)
      if (id) precalentarVideo(id)
    },
    onScrollCapture: cancel,
  }
}

export const App = () => {
  // Lo poco que pinta la app (la esquina, el aviso de la imagen en imagen) va en el idioma de la página.
  const idioma = useIdioma()
  useEffect(() => android.fijarIdioma(idioma), [idioma])
  const route = useRoute()
  const account = useAuth()
  const status = useAppStatus()
  const { loaded: preferencesLoaded, preferences, update } = usePreferences()
  // Al abrir, lo que se vio la última vez mientras se comprueba la cuenta y llega lo de ahora (useHome).
  const home = useHome(account.auth)
  const { auth, refresh: refreshHome, resource, signedIn, sketch, unreachable } = home
  const data = resource.kind === "ready" ? resource.value : undefined
  // Tus seguidos, por espectadores o primero los que más ves (watch-time.ts), en Inicio y para las flechas del canal.
  const [order, setOrder] = useFollowedOrder()
  const lists = useHomeChannels(data, sketch, order)
  const { following, pinned, pinsStatus, popular, recents, refreshPins } = lists

  // El gesto de refrescar también vuelve a consultar los fijados si falló Inicio o la cuenta.
  const refresh = useCallback(
    async (load = refreshHome) => {
      await Promise.all([load(), refreshPins()])
    },
    [refreshHome, refreshPins],
  )
  useRefreshWhileVisible(refresh, REFRESH_MS)
  const atHome = route.view === "home"
  useRefreshOnReturnHome(atHome, refresh)
  // Lo que llega de otro dispositivo (la sincronización, D57): «Seguir viendo», al día sin salir de Inicio.
  const synced = useSyncedVersion()
  useEffect(() => {
    if (synced > 0) void refreshHome()
  }, [refreshHome, synced])

  // Como en la extensión, solo abrir un empalme completo si el último canal visto sigue en directo.
  const visible = usePageVisible()
  useOpeningPrewarm(
    atHome,
    recents[0],
    preferences.latencyMode,
    preferencesLoaded && visible && unreachable === undefined,
    prewarmInApp,
  )
  const tap = usePrecalentarAlTocar(preferencesLoaded ? preferences.latencyMode : undefined)

  // El último canal abierto desde una lista o la búsqueda, con lo que se sabía de él; si se llega por la dirección,
  // lo que digan las listas.
  const [opened, setOpened] = useState<Channel>()
  const open = useCallback((channel: Channel) => {
    setOpened(channel)
    navigate({ login: channel.login, view: "channel" })
  }, [])
  const channel = useMemo(
    (): Channel | undefined =>
      route.view === "channel" ? channelToShow(route.login, opened, lists) : undefined,
    [lists, opened, route],
  )
  // Las flechas del canal recorren la lista de la que salió, como ↑ ↓ en la TV y la extensión.
  const lineup = useMemo(() => lineupOf(channel?.login, lists), [channel, lists])
  const step = useCallback((next: Channel) => {
    setOpened(next)
    navigate({ login: next.login, view: "channel" }, true)
  }, [])

  // Lo escrito sigue al volver de un canal, sin volver a pintar Inicio por cada tecla.
  const lastQuery = useRef("")

  // El directorio (D49) sigue montado debajo de lo que se abre desde él, como Inicio: al volver de un canal, la lista de
  // su categoría está donde se dejó, y al volver de una categoría, el directorio también. Se desmonta al salir de él
  // (a Inicio, a la búsqueda o a la cuenta).
  const hash = routeHash(route)
  const [directorio, setDirectorio] = useState<{
    readonly hash: string
    readonly lista: boolean
    readonly slug?: string
  }>({ hash: "", lista: false })
  if (directorio.hash !== hash) {
    setDirectorio(
      route.view === "categories"
        ? { hash, lista: true }
        : route.view === "category"
          ? { hash, lista: directorio.lista, slug: route.slug }
          : route.view === "channel" || route.view === "vod"
            ? { ...directorio, hash }
            : { hash, lista: false },
    )
  }

  // El minirreproductor (o el PiP): ampliar es volver al canal o al VOD; si se cierra estando en él (el PiP), a Inicio,
  // sin pasar por el historial (atrás podría montar otro canal y abrirlo, con la app ya en segundo plano).
  const enCanal = route.view === "channel" || route.view === "vod"
  useEffect(() => {
    const onMini = (event: Event): void => {
      const mini = (event as CustomEvent<Mini>).detail
      if (mini.accion === "cerrar") {
        // Lo último guardado del vídeo que se cierra sale ya hacia los otros dispositivos (D57).
        window.api.sync?.changed(true)
        if (enCanal) aInicio()
      } else if ("canal" in mini) navigate({ login: mini.canal, view: "channel" })
      else if (location.hash !== rutaDelVod(mini.vod)) location.hash = rutaDelVod(mini.vod)
    }
    addEventListener("goodttv-mini", onMini)
    return () => removeEventListener("goodttv-mini", onMini)
  }, [enCanal])

  return (
    <div className="app" {...tap}>
      <PinSaveNotice />
      <Inicio
        account={auth?.kind === "authenticated" ? auth : undefined}
        following={following}
        hidden={!atHome}
        onOpen={open}
        onOrder={setOrder}
        onRefresh={refresh}
        onRetry={() => refresh(home.retry)}
        onRetryAccount={() => refresh(account.reload)}
        order={order}
        pinned={pinned}
        pinsStatus={pinsStatus}
        popular={popular}
        recents={recents}
        resource={resource}
        signedIn={signedIn}
        sketch={sketch}
        synced={synced}
        unreachable={unreachable}
      />
      {route.view === "search" ? <Busqueda lastQuery={lastQuery} onOpen={open} /> : null}
      {route.view === "account" ? (
        <Cuenta
          account={account}
          onPreferences={update}
          preferences={preferences}
          status={status}
        />
      ) : null}
      {directorio.lista ? <Categorias hidden={route.view !== "categories"} /> : null}
      {directorio.slug === undefined ? null : (
        <Categoria hidden={route.view !== "category"} onOpen={open} slug={directorio.slug} />
      )}
      {route.view === "vod" ? (
        <Vod at={route.at} id={route.id} live={route.live} preferences={preferences} />
      ) : null}
      {channel === undefined ? null : (
        // Sin key por canal: al cambiar con las flechas se queda montado (el chat en horizontal sigue como estaba).
        <Canal
          canChat={auth?.kind === "authenticated" && auth.canChat === true}
          channel={channel}
          lineup={lineup}
          onStep={step}
          preferences={preferences}
          preferencesLoaded={preferencesLoaded}
          signedIn={signedIn}
        />
      )}
    </div>
  )
}
