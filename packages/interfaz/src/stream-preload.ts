import { useCallback, useEffect, useRef } from "react"
import type { Channel } from "./channel"
import { usePageVisible } from "./page-visible"
import { constrainedConnection, prefetchStreamTokens } from "./player/prewarm"
import { prefetchVodAccess } from "./vod-cache"

type Preload = (logins: readonly string[]) => void
const prepareVisible: Preload = (logins) => prefetchStreamTokens(logins, true)

// En la búsqueda solo se prepara el directo elegido, cuando la consulta y la selección
// se han estabilizado. Cambiar de opción, ocultar la página o cerrar cancela la espera.
export const useSearchPreload = (
  channel: Channel | undefined,
  preload: Preload = prepareVisible,
) => {
  const visible = usePageVisible()
  const login = channel?.live ? channel.login : undefined
  useEffect(() => {
    if (!login || !visible) return
    const timer = setTimeout(() => preload([login]), 300)
    return () => clearTimeout(timer)
  }, [login, preload, visible])
}

// Con loading="lazy", Chrome llega a pedir las 30 miniaturas de debajo del directo mientras aún
// baja el primer fragmento. Un observador compartido por las tarjetas y el chat. La URL va en data-src.
let visibleImages: IntersectionObserver | undefined

export const loadVisibleImage = (image: HTMLImageElement | null) => {
  if (image === null) return
  visibleImages ??= new IntersectionObserver((entries, current) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting || !(target instanceof HTMLImageElement)) continue
      current.unobserve(target)
      const src = target.dataset["src"]
      if (target.isConnected && src) target.src = src
    }
  })
  const observer = visibleImages
  observer.observe(image)
  return () => observer.unobserve(image)
}

// Al volver en Android se conserva el desplazamiento. Preparar las filas que se ven y, solo
// al parar de desplazarse, hasta dos lotes más de las que hayan entrado y sigan a la vista.
export const useVisibleStreamTokens = (
  shown: boolean,
  listKey: number | string | undefined,
  {
    preload = prepareVisible,
    warmConnections,
    sidebar = false,
  }: {
    preload?: Preload
    warmConnections?: () => void
    sidebar?: boolean
  } = {},
) => {
  const page = useRef<HTMLDivElement>(null)
  const visible = usePageVisible()
  // En Inicio, reabrir conexiones al volver aunque todavía falten los datos. No por cada refresco.
  useEffect(() => {
    if (shown && visible) warmConnections?.()
  }, [shown, visible, warmConnections])
  useEffect(() => {
    if (!shown || !visible || listKey === undefined || page.current === null) return
    const list = page.current
    const links = list.querySelectorAll("[data-live-login]")
    if (links.length === 0) return
    const entered = new Set<Element>()
    const prepared = new Set<string>()
    let batches = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let active = true
    const prepare = () => {
      timer = undefined
      if (!active || document.visibilityState !== "visible") return
      // En una red limitada solo se conserva el lote inicial de Inicio o Categorías.
      if ((sidebar || batches > 0) && constrainedConnection()) return stop()
      const logins: string[] = []
      for (const link of links) {
        if (!entered.has(link) || !list.contains(link)) continue
        const login = link.getAttribute("data-live-login")
        if (!login || prepared.has(login)) continue
        prepared.add(login)
        logins.push(login)
        if (logins.length === 6) break
      }
      entered.clear()
      if (logins.length === 0) return
      preload(logins)
      batches++
      if (sidebar || batches === 3 || constrainedConnection()) stop()
    }
    const observer = new IntersectionObserver((entries) => {
      if (!active) return
      for (const entry of entries) {
        if (entry.isIntersecting) entered.add(entry.target)
        else entered.delete(entry.target)
      }
      if (batches === 0 && timer === undefined) prepare()
    })
    // En Android se desplaza la propia pantalla y en la extensión su contenedor. Puede seguir
    // moviéndose sin cruzar el borde de otra fila, por eso medimos la pausa con scroll.
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.contains(list)) return
      clearTimeout(timer)
      timer = setTimeout(prepare, 300)
    }
    const stop = () => {
      active = false
      clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener("scroll", onScroll, true)
    }
    document.addEventListener("scroll", onScroll, true)
    for (const link of links) observer.observe(link)
    return stop
  }, [listKey, preload, shown, sidebar, visible])
  return page
}

// Un solo observador por lista. Solo la primera visible prepara las listas HLS. Hasta cinco
// más aprovechan el mismo POST para el acceso, sin descargar sus listas, fichas ni vídeo.
export const useFirstVod = (id: string | null, prepare: (id: string) => void) =>
  useCallback(
    (tile: HTMLElement | null) => {
      // La primera tarjeta puede ser el VOD que se está viendo. También monta el observador,
      // pero solo las que se pueden abrir tienen data-vod-id.
      if (tile === null || tile.previousElementSibling !== null) return
      if (id === null && tile.nextElementSibling === null) return
      const list = tile.parentElement
      if (list === null) return
      let watching = true
      let mounted = true
      const observer = new IntersectionObserver(
        (entries) => {
          if (!watching || document.visibilityState !== "visible" || list.closest("[inert]")) return
          const ids = new Set<string>()
          for (const entry of entries) {
            const video = entry.target.getAttribute("data-vod-id")
            if (entry.intersectionRatio >= 0.01 && video && list.contains(entry.target))
              ids.add(video)
            if (ids.size === 6) break
          }
          const [first, ...others] = ids
          if (!first) return
          stop()
          if (constrainedConnection()) prepare(first)
          else
            void prefetchVodAccess(first, others)
              .then((warm) => {
                if (warm && mounted && !document.hidden && !list.closest("[inert]")) prepare(first)
              })
              .catch(() => undefined)
        },
        { threshold: 0.01 },
      )
      const watch = () => {
        observer.disconnect()
        if (document.visibilityState === "visible")
          for (const link of list.querySelectorAll("[data-vod-id]")) observer.observe(link)
      }
      const stop = () => {
        watching = false
        observer.disconnect()
        document.removeEventListener("visibilitychange", watch)
      }
      document.addEventListener("visibilitychange", watch)
      watch()
      return () => {
        mounted = false
        stop()
      }
    },
    [id, prepare],
  )

// Al cambiar de canal, el reproductor conserva la fase del anterior hasta su primer efecto. No adelantar
// el VOD ni los vecinos del nuevo mientras todavía espera el primer fotograma.
export const useVisiblePlayback = (login: string, playing: boolean): boolean => {
  const visible = usePageVisible()
  const previous = useRef(login)
  useEffect(() => {
    previous.current = login
  }, [login])
  return visible && playing && previous.current === login
}

// Las mismas dos opciones para las flechas y la precarga. Con dos canales las dos llevan al mismo.
export const useChannelNeighbors = (
  lineup: readonly Channel[],
  login: string,
  prepare: boolean,
  preload: Preload = prepareVisible,
) => {
  const position = lineup.findIndex((channel) => channel.login === login)
  const neighbor = (delta: number) =>
    position < 0 || lineup.length < 2
      ? undefined
      : lineup[(position + delta + lineup.length) % lineup.length]
  const previous = neighbor(-1)
  const next = neighbor(1)
  const before = previous?.login
  const after = next?.login
  useEffect(() => {
    if (prepare && before !== undefined && after !== undefined) {
      preload(before === after ? [before] : [before, after])
    }
  }, [after, before, preload, prepare])
  return { next, previous }
}
