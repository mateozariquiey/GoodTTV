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

const BATCH_SIZE = 6
const MAX_PREPARED = 24
const BATCH_SPACING_MS = 1200
const SCROLL_SETTLE_MS = 300
// Por debajo de PREPARED_MS - REFRESH_BEFORE_MS (3,5 min) en twitch-source.ts para renovar
// las sesiones visibles antes de que caduquen sin abrir nuevas ni pagar otro anuncio.
const KEEPALIVE_MS = 210_000

// Al volver en Android se conserva el desplazamiento. Prepara todos los directos a la vista
// en lotes espaciados de seis (hasta 24) y los mantiene vivos mientras la página sea visible.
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
    const inView = new Set<Element>()
    const prepared = new Set<string>()
    let sentInitial = false
    let scrollTimer: ReturnType<typeof setTimeout> | undefined
    let batchTimer: ReturnType<typeof setTimeout> | undefined
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined
    let active = true

    const clearBatch = () => {
      if (batchTimer !== undefined) {
        clearTimeout(batchTimer)
        batchTimer = undefined
      }
    }

    const hasPending = (): boolean => {
      if (prepared.size >= MAX_PREPARED) return false
      for (const link of links) {
        if (!inView.has(link) || !list.contains(link)) continue
        const login = link.getAttribute("data-live-login")
        if (login && !prepared.has(login)) return true
      }
      return false
    }

    const flush = () => {
      scrollTimer = undefined
      clearBatch()
      if (!active || document.visibilityState !== "visible") return
      const limited = constrainedConnection()
      // En una red limitada solo se conserva el primer lote de Inicio o Categorías; nada en la columna.
      if (limited && (sidebar || sentInitial)) return stop()
      const logins: string[] = []
      for (const link of links) {
        if (prepared.size >= MAX_PREPARED) break
        if (!inView.has(link) || !list.contains(link)) continue
        const login = link.getAttribute("data-live-login")
        if (!login || prepared.has(login)) continue
        prepared.add(login)
        logins.push(login)
        if (logins.length === BATCH_SIZE) break
      }
      if (logins.length === 0) return
      preload(logins)
      sentInitial = true
      if (limited) return stop()
      if (hasPending()) batchTimer = setTimeout(flush, BATCH_SPACING_MS)
    }

    const observer = new IntersectionObserver((entries) => {
      if (!active) return
      for (const entry of entries) {
        if (entry.isIntersecting) inView.add(entry.target)
        else inView.delete(entry.target)
      }
      if (!sentInitial && scrollTimer === undefined) flush()
    })
    // En Android se desplaza la propia pantalla y en la extensión su contenedor. Puede seguir
    // moviéndose sin cruzar el borde de otra fila, por eso medimos la pausa con scroll.
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.contains(list)) return
      clearTimeout(scrollTimer)
      clearBatch()
      scrollTimer = setTimeout(flush, SCROLL_SETTLE_MS)
    }
    const stop = () => {
      active = false
      clearTimeout(scrollTimer)
      clearBatch()
      if (keepaliveTimer !== undefined) clearInterval(keepaliveTimer)
      observer.disconnect()
      document.removeEventListener("scroll", onScroll, true)
    }
    keepaliveTimer = setInterval(() => {
      if (!active || document.visibilityState !== "visible" || constrainedConnection()) return
      prepared.clear()
      if (scrollTimer === undefined && batchTimer === undefined) flush()
    }, KEEPALIVE_MS)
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
