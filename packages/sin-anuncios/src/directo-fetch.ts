import { createDirecto, type Directo, type DirectoOptions } from "./directo"
import { createDirectoHuecos } from "./directo-huecos"

// En una página (la extensión, Android) no hay servidor local: las peticiones fetch de la página a sus propias rutas
// /stream/ las atiende el directo en memoria, como un service worker. Así el reproductor pide igual que en la TV
// (useHlsPlayer.ts), con hls.js usando su FetchLoader. Todo lo demás pasa al fetch del navegador.
// Caché efímera de un fragmento precargado especulativamente: si el reproductor pide esa misma URL segundos después,
// recibe la respuesta ya en vuelo sin pagar otra ida y vuelta ni DNS/TLS.
type Prefetched = {
  readonly abort: AbortController
  readonly promise: Promise<Response>
  readonly timer: ReturnType<typeof setTimeout>
}

export type TakenPrefetch = {
  readonly abort: () => void
  readonly promise: Promise<Response>
}

const PREFETCH_TTL_MS = 8000

export const createSegmentPrefetcher = (nativeFetch: typeof fetch) => {
  const entries = new Map<string, Prefetched>()
  const drop = (url: string, abort: boolean): void => {
    const entry = entries.get(url)
    if (entry === undefined) return
    entries.delete(url)
    clearTimeout(entry.timer)
    if (abort) entry.abort.abort()
  }
  const prefetchOne = (url: string): void => {
    if (entries.has(url)) return
    const abort = new AbortController()
    const promise = nativeFetch(url, { cache: "no-store", signal: abort.signal })
    // Si falla antes de abrir, liberar el hueco y dejar de contarla para elegir la calidad.
    // Una petición que ya se entregó no debe retirar la siguiente de la misma URL.
    const failed = () => {
      if (entries.get(url)?.abort === abort) drop(url, true)
    }
    void promise.then((response) => {
      if (!response.ok) failed()
    }, failed)
    const timer = setTimeout(() => drop(url, true), PREFETCH_TTL_MS)
    entries.set(url, { abort, promise, timer })
  }
  return {
    prefetch: (url: string, map: string | null) => {
      // Varias celdas pueden pedir el mapa y el fragmento a la vez. Si no caben,
      // dejar que el reproductor los pida normalmente, sin cancelar otra descarga.
      const missing = Number(!entries.has(url)) + Number(map !== null && !entries.has(map))
      if (entries.size + missing > 3) return () => false
      if (map !== null) prefetchOne(map)
      prefetchOne(url)
      const first = entries.get(url)
      return () => entries.get(url) === first
    },
    take: (url: string): TakenPrefetch | null => {
      const entry = entries.get(url)
      if (entry === undefined) return null
      drop(url, false)
      return { abort: () => entry.abort.abort(), promise: entry.promise }
    },
  }
}

export const createDirectoFetch = (
  directo: Directo,
  origin: string,
  nativeFetch: typeof fetch,
  takePrefetched?: (url: string) => TakenPrefetch | null,
): typeof fetch => {
  const prefix = `${origin}/stream/` // por prefijo: URL.origin no vale con chrome-extension: fuera de Chrome
  return async (input, init) => {
    const request = new Request(input, init)
    if (!request.url.startsWith(prefix)) {
      const { signal } = request
      signal.throwIfAborted()
      const prefetched =
        request.method === "GET" && !request.headers.has("range") && takePrefetched !== undefined
          ? takePrefetched(request.url)
          : null
      if (prefetched !== null) {
        const onAbort = (): void => prefetched.abort()
        signal.addEventListener("abort", onAbort, { once: true })
        try {
          const response = await prefetched.promise
          signal.throwIfAborted()
          if (response.ok) {
            return new Response(response.body?.pipeThrough(new TransformStream(), { signal }), {
              headers: response.headers,
              status: response.status,
              statusText: response.statusText,
            })
          }
          signal.removeEventListener("abort", onAbort)
        } catch (error) {
          signal.removeEventListener("abort", onAbort)
          if (signal.aborted) throw signal.reason ?? error
          // Si la precarga falló sin que el consumidor cancelara, pedimos el fragmento por red normal.
        }
        prefetched.abort() // Una respuesta HTTP fallida puede seguir descargando su cuerpo.
      }
      return nativeFetch(request)
    }
    const url = new URL(request.url)
    const { signal } = request
    signal.throwIfAborted()
    // Como un fetch de verdad: si quien pide lo cancela, la promesa falla aunque el directo aún no haya contestado.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    const response = await Promise.race([
      directo.handle(url, { range: request.headers.get("range"), signal }),
      aborted,
    ])
    // Y si lo cancela mientras lee el cuerpo, la lectura falla.
    const answer = new Response(response.body?.pipeThrough(new TransformStream(), { signal }), {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    })
    // hls.js resuelve las URL relativas de la lista (/stream/vod?…) con la de la respuesta, que en una Response
    // construida está vacía.
    Object.defineProperty(answer, "url", { value: url.href })
    return answer
  }
}

// Crea el directo y pone en la página el fetch que lo atiende. El directo pide a Twitch con el fetch original del
// navegador, así que sus peticiones no pasan por sí mismo. Con huecos, varios canales a la vez (directo-huecos.ts).
export const installDirecto = ({
  huecos = false,
  ...options
}: DirectoOptions & { readonly huecos?: boolean } = {}): Directo => {
  const nativeFetch = globalThis.fetch.bind(globalThis)
  const prefetcher = createSegmentPrefetcher(nativeFetch)
  const create = huecos ? createDirectoHuecos : createDirecto
  const directo = create({
    fetch: nativeFetch,
    onPrefetchSegment: prefetcher.prefetch,
    ...options,
  })
  globalThis.fetch = createDirectoFetch(directo, location.origin, nativeFetch, prefetcher.take)
  directo.abrirConexiones() // lo normal es abrir un canal poco después de abrir la página
  return directo
}
