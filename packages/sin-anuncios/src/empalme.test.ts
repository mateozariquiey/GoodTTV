import { afterEach, describe, expect, it, vi } from "vitest"
import { Empalme, type EmpalmeEvent, type EmpalmeOptions, type Published } from "./empalme"
import { AUDIO_ONLY_WANT } from "./playlist"
import { NotLiveError, type VodSegment, type VodSource } from "./twitch-source"

// Listas sintéticas. Índice común i ↔ PDT 12:00:00 + 2·i s, URL https://x/u{i}.ts (con una consulta propia de la
// sesión, como en Twitch).
const t = (i: number, extra = 0): string =>
  new Date(Date.UTC(2026, 9, 10, 12, 0, 0) + i * 2000 + extra * 1000).toISOString()
type Item =
  | readonly ["l", number, number?]
  | readonly ["A"]
  | readonly ["D"]
  | readonly ["p", number]
  | readonly ["pA"]
  | readonly ["S", number] // otra LIVE-SEQUENCE, la del tramo que sigue
const playlist = (
  mseq: number,
  lseq: number | null,
  items: readonly Item[],
  pdtShift = 0,
): string => {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    `#EXT-X-MEDIA-SEQUENCE:${mseq}`,
  ]
  if (lseq !== null) lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${lseq}`)
  let ad = 0
  for (const item of items) {
    if (item[0] === "D") lines.push("#EXT-X-DISCONTINUITY")
    else if (item[0] === "l") {
      lines.push(
        `#EXT-X-PROGRAM-DATE-TIME:${t(item[1] + pdtShift, item[2] ?? 0)}`,
        "#EXTINF:2.000,live",
        `https://x/u${item[1]}.ts?s=${mseq}`,
      )
    } else if (item[0] === "A") {
      lines.push(
        `#EXT-X-PROGRAM-DATE-TIME:${t(1000 + ad)}`,
        "#EXTINF:2.000,Amazon|1",
        `https://x/ad${ad++}.ts`,
      )
    } else if (item[0] === "p") lines.push(`#EXT-X-TWITCH-PREFETCH:https://x/pf${item[1]}.ts`)
    else if (item[0] === "S") lines.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${item[1]}`)
    else lines.push("#EXT-X-TWITCH-PREFETCH:https://x/adpf.ts")
  }
  return lines.join("\n")
}
const L = (a: number, b: number): Item[] =>
  Array.from({ length: b - a + 1 }, (_, k) => ["l", a + k] as const)
const A = (n: number): Item[] => Array.from({ length: n }, () => ["A"] as const)

// Tiempo de contenido simulado: índice común i empieza en 1000 + 2·(i − 100); el trozo k del VOD (10 s, cinco
// fragmentos) empieza en 1000 + shift + 10·k.
const probeWith =
  (shift = 0) =>
  async (url: string): Promise<number> => {
    const vod = url.match(/vod(\d+)/)
    if (vod !== null) return 1000 + shift + Number(vod[1]) * 10
    return 1000 + 2 * (Number(url.match(/u(\d+)/)?.[1]) - 100)
  }

const created: Empalme[] = []
const make = (options: Partial<EmpalmeOptions> & { readonly sources: readonly string[] }) => {
  const events: EmpalmeEvent[] = []
  const empalme = new Empalme({
    channel: "x",
    fillPollMs: 1,
    log: (e) => events.push(e),
    ...options,
  })
  created.push(empalme)
  for (const session of empalme.sessionsForTests)
    Object.assign(session, { state: "abierta", url: "x" })
  return { empalme, events, sessions: empalme.sessionsForTests }
}
afterEach(() => {
  for (const empalme of created.splice(0)) empalme.stop()
  vi.useRealTimers()
})
const shape = (out: readonly Published[]): string =>
  out.map((o) => `${o.source === "vod" ? "V" : o.seq}${o.discontinuity ? "D" : ""}`).join(" ")
const tick = (): Promise<void> => new Promise((done) => setTimeout(done, 30))

describe("numeración común", () => {
  it("casa sesiones con numeraciones distintas (preroll y midroll) sin repetir ni publicar anuncios", () => {
    const { empalme, sessions } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(100, 100, [...L(100, 104), ["p", 105], ["p", 106]]))
    empalme.receive(embed, playlist(0, null, A(3)))
    empalme.receive(embed, playlist(0, 103, [...A(3), ["D"], ...L(103, 106)], -0.4))
    empalme.receive(site, playlist(102, 102, [...L(102, 106), ["D"], ["pA"], ["pA"]]))
    empalme.receive(site, playlist(104, 104, [...L(104, 106), ["D"], ...A(3)]))
    empalme.receive(embed, playlist(4, 104, L(104, 110)))
    empalme.receive(site, playlist(110, 111, [...A(3), ["D"], ...L(111, 112)]))
    empalme.receive(embed, playlist(8, 108, L(108, 112)))
    const out = empalme.publishedForTests
    expect(out.map((o) => o.seq)).toEqual([103, 104, 105, 106, 107, 108, 109, 110, 111, 112])
    expect(out.some((o) => o.url.includes("ad"))).toBe(false)
    // Hora publicada en el reloj común, aunque embed vaya 0,8 s por detrás.
    expect(out.every((o) => o.pdt === t(o.seq ?? 0))).toBe(true)
  })

  it("publica los últimos 100 s, más de lo que el reproductor deja quedarse atrás", () => {
    const { empalme, sessions } = make({ sources: ["embed"] })
    const [embed] = sessions
    if (embed === undefined) throw new Error("sin sesiones")
    // Un hueco (121-124 no llegan nunca) deja una discontinuidad que luego sale de la lista.
    for (let k = 0; k <= 80; k++) {
      const last = 104 + k
      if (last >= 121 && last <= 124) continue
      const first = last > 124 ? Math.max(100 + k, 125) : 100 + k
      empalme.receive(embed, playlist(first, first, L(first, last)))
    }
    const out = empalme.publishedForTests
    expect(out.at(-1)?.seq).toBe(184)
    expect(out.reduce((total, o) => total + o.duration, 0)).toBe(100)
    expect(out[0]?.seq).toBe(135)
    expect(empalme.playlist()).toContain("#EXT-X-DISCONTINUITY-SEQUENCE:1")
  })

  it("retira los prefetch que dejan de estar confirmados", () => {
    const { empalme, sessions, events } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(embed, playlist(50, 50, L(50, 52)))
    empalme.receive(site, playlist(48, 48, [...L(48, 52), ["p", 53], ["p", 54]]))
    empalme.receive(site, playlist(53, null, A(16)))
    expect([...site.live.values()].some((e) => e.prefetch)).toBe(false)
    expect(events.filter((e) => e.ev === "reclasificado")).toHaveLength(2)
  })

  it("con una sola sesión, espera durante el anuncio y retoma en el primer directo", () => {
    const { empalme, sessions, events } = make({ sources: ["embed"] })
    const [embed] = sessions
    if (embed === undefined) throw new Error("sin sesiones")
    empalme.receive(embed, playlist(100, 100, L(100, 104)))
    empalme.receive(embed, playlist(100, 100, [...L(100, 104), ["D"], ...A(5)]))
    empalme.receive(embed, playlist(105, null, A(20)))
    empalme.receive(embed, playlist(110, 115, [...A(15), ["D"], ...L(115, 116)]))
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 115D 116")
    expect(events.some((e) => e.ev === "tardio")).toBe(false)
  })

  it("descarta un fragmento con otra ruta para el mismo índice", () => {
    const { empalme, sessions } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(10, 10, L(10, 13)))
    empalme.receive(
      embed,
      playlist(10, 10, L(10, 13)).replace("https://x/u12.ts", "https://y/otra12.ts"),
    )
    expect(embed.live.has(12)).toBe(false)
  })

  it("en el modo sin paradas empieza a publicar más atrás del borde", () => {
    const { empalme, sessions } = make({ sources: ["site"], startBackSeconds: 10 })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(100, 100, L(100, 114)))
    expect(empalme.publishedForTests[0]?.seq).toBe(109) // 114 − 10 s / 2 s
  })

  it("con relleno, TARGETDURATION es fija desde el principio", () => {
    const vodSource: VodSource = { refresh: async () => undefined, segments: [] }
    const { empalme, sessions } = make({ sources: ["site"], vodSource })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(100, 100, L(100, 104)))
    expect(empalme.playlist()).toContain("#EXT-X-TARGETDURATION:13")
    expect(empalme.playlist()).toContain("#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES")
  })
})

describe("arranque", () => {
  const variant = (resolution: string, url: string) => ({
    bandwidth: resolution === "1920x1080" ? 6000 : 3000,
    fps: 60,
    name: resolution,
    resolution,
    url,
  })
  const opened = (main: ReturnType<typeof variant>, ...others: ReturnType<typeof variant>[]) => ({
    ...main,
    broadcastId: "b1",
    expires: 0,
    variants: [main, ...others],
  })

  it.each(["vuelta", "anuncio", "lista congelada"])(
    "en el DVR consulta solo la primera lista y recupera las otras ante %s",
    async (cause) => {
      vi.useFakeTimers()
      let n = 100
      let ad = false
      let frozen = false
      const backup = vi.fn()
      const empalme = new Empalme({
        channel: "x",
        fetchPlaylist: async (url) => {
          if (url === "embed") backup()
          else if (ad) return playlist(n, null, A(3))
          else if (!frozen) n++
          return playlist(n, n, L(n, n + 4))
        },
        openSession: async (_channel, type) => opened(variant("1280x720", type)),
        sources: ["site", "embed"],
      })
      created.push(empalme)
      await empalme.start()
      await vi.advanceTimersByTimeAsync(2100)
      expect(backup).toHaveBeenCalled()
      backup.mockClear()
      empalme.standby()
      await vi.advanceTimersByTimeAsync(12_000)
      expect(backup).not.toHaveBeenCalled()
      if (cause === "vuelta") empalme.newVisit()
      if (cause === "anuncio") ad = true
      if (cause === "lista congelada") frozen = true
      await vi.advanceTimersByTimeAsync(5100)
      expect(backup).toHaveBeenCalled()
    },
  )

  it.each(["a", "c"])(
    "en solo audio recupera los otros dos sondeos si se atasca %s",
    async (slow) => {
      vi.useFakeTimers()
      const calls = new Set<string>()
      let blocked = false
      const empalme = new Empalme({
        channel: "x",
        sources: ["a", "b", "c", "d"],
        want: AUDIO_ONLY_WANT,
        openSession: async (_channel, type) => opened({ ...variant("audio_only", type), fps: 0 }),
        fetchPlaylist: async (url) => {
          calls.add(url)
          if (blocked && url === slow) await new Promise((done) => setTimeout(done, 6500))
          const n = Math.floor(Date.now() / 2000)
          return playlist(n, n, L(n, n + 4))
        },
      })
      created.push(empalme)
      await empalme.start()
      await vi.advanceTimersByTimeAsync(4100)
      calls.clear()
      await vi.advanceTimersByTimeAsync(8000)
      expect(calls).toEqual(new Set(["a", "c"]))
      blocked = true
      await vi.advanceTimersByTimeAsync(5000)
      expect(calls).toEqual(new Set(["a", "b", "c", "d"]))
      blocked = false
      await vi.advanceTimersByTimeAsync(10_000)
      calls.clear()
      await vi.advanceTimersByTimeAsync(8000)
      expect(calls).toEqual(new Set(["a", "c"]))
    },
  )

  it("abre las sesiones a la vez y publica con la primera que da directo, sin esperar a las demás", async () => {
    const order: string[] = []
    let releaseSite = (): void => undefined
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: async (_channel, type) => {
        if (type === "site") await new Promise<void>((done) => (releaseSite = done))
        order.push(type)
        return opened(variant("1920x1080", `https://x/${type}.m3u8`))
      },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    void empalme.start()
    await empalme.waitFor(0, 1000)
    expect(order).toEqual(["embed"]) // site sigue abriendo
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104")
    releaseSite()
  })

  it("avisa de la lista de cada sesión que abre", async () => {
    const lists: string[] = []
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      onListOpened: (url) => lists.push(url),
      openSession: async (_channel, type) => opened(variant("1920x1080", `https://x/${type}.m3u8`)),
      sources: ["embed"],
    })
    created.push(empalme)
    void empalme.start()
    await empalme.waitFor(0, 1000)
    expect(lists).toEqual(["https://x/embed.m3u8"])
  })

  it("si otra sesión ya fijó la calidad, usa esa misma de su lista maestra", async () => {
    let releaseEmbed = (): void => undefined
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: async (_channel, type) => {
        if (type === "site") return opened(variant("1920x1080", "https://x/site-1080.m3u8"))
        await new Promise<void>((done) => (releaseEmbed = done))
        // Pedida sin calidad (las dos a la vez), embed habría elegido otra.
        return opened(
          variant("1280x720", "https://x/embed-720.m3u8"),
          variant("1920x1080", "https://x/embed-1080.m3u8"),
        )
      },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    const started = empalme.start()
    await tick()
    releaseEmbed()
    await started
    expect(empalme.sessionsForTests.map((s) => s.url)).toEqual([
      "https://x/site-1080.m3u8",
      "https://x/embed-1080.m3u8",
    ])
    expect(empalme.status()).toMatchObject({ playing: "1920x1080@60", quality: "1920x1080@60" })
  })

  // Como openVariant (pickVariant): la variante pedida o, si el canal no la tiene, la misma resolución, la mejor que no
  // pase de ella o la primera de su lista.
  const offering =
    (...variants: ReturnType<typeof variant>[]) =>
    async (
      _channel: string,
      _type: string,
      _device: string,
      want: { readonly fps: number; readonly resolution: string } | null,
    ) => {
      const height = (resolution: string): number => Number(resolution.split("x")[1])
      const main =
        want === null
          ? variants[0]
          : (variants.find((v) => v.resolution === want.resolution && v.fps === want.fps) ??
            variants.find((v) => v.resolution === want.resolution) ??
            variants.find((v) => height(v.resolution) <= height(want.resolution)) ??
            variants[0])
      if (main === undefined) throw new Error("sin variantes")
      return opened(main, ...variants.filter((v) => v !== main))
    }

  it("si una sesión no tiene la calidad que fijó otra, usa la más parecida; suena la de la primera (REP-4)", async () => {
    let releaseEmbed = (): void => undefined
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: async (...args) => {
        if (args[1] === "site") {
          return offering(
            variant("1920x1080", "https://x/site-1080.m3u8"),
            variant("1280x720", "https://x/site-720.m3u8"),
          )(...args)
        }
        await new Promise<void>((done) => (releaseEmbed = done))
        return offering(variant("1280x720", "https://x/embed-720.m3u8"))(...args)
      },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    const started = empalme.start()
    await tick()
    releaseEmbed()
    await started
    expect(empalme.sessionsForTests.map((s) => s.url)).toEqual([
      "https://x/site-1080.m3u8",
      "https://x/embed-720.m3u8",
    ])
    expect(empalme.status()).toMatchObject({ playing: "1920x1080@60", quality: "1920x1080@60" })
  })

  it("si el canal no tiene la calidad pedida (elegida en otro canal), usa la de reserva", async () => {
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: offering(variant("1920x1080", "https://x/1080.m3u8")),
      sources: ["site", "embed"],
      want: { fps: 60, resolution: "1280x720" },
    })
    created.push(empalme)
    await empalme.start()
    await empalme.waitFor(0, 1000)
    expect(empalme.status()).toMatchObject({ offline: false, published: 4 })
    expect(empalme.sessionsForTests.map((s) => s.url)).toEqual([
      "https://x/1080.m3u8",
      "https://x/1080.m3u8",
    ])
    // El menú enseña la que suena; la pedida sigue siendo con la que se compara una petición nueva (directo.ts).
    expect(empalme.status()).toMatchObject({ playing: "1920x1080@60", quality: "1280x720@60" })
  })

  it("si la emisión nueva ya no tiene la calidad fijada, reinicia la línea de tiempo con la de reserva", async () => {
    vi.useFakeTimers()
    let broadcast = 1
    const events: EmpalmeEvent[] = []
    const empalme = new Empalme({
      channel: "x",
      // La lista de la emisión anterior deja de existir; la nueva empieza su numeración de cero.
      fetchPlaylist: async (url) => {
        if (url.includes("e1")) {
          if (broadcast === 2) throw new Error("HTTP 404")
          return playlist(5000, 5000, L(5000, 5004))
        }
        return playlist(0, 0, L(0, 3))
      },
      log: (e) => events.push(e),
      openSession: async (...args) =>
        broadcast === 1
          ? opened(variant("1920x1080", "https://x/e1-1080.m3u8"))
          : {
              ...(await offering(variant("1280x720", "https://x/e2-720.m3u8"))(...args)),
              broadcastId: "b2",
            },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    void empalme.start()
    await vi.advanceTimersByTimeAsync(10)
    expect(shape(empalme.publishedForTests)).toBe("5001 5002 5003 5004")
    broadcast = 2
    await vi.advanceTimersByTimeAsync(5000)
    expect(events.some((e) => e.ev === "nueva-emision")).toBe(true)
    expect(shape(empalme.publishedForTests)).toBe("5001 5002 5003 5004 0D 1 2 3")
    expect(empalme.status()).toMatchObject({ playing: "1280x720@60", quality: "1920x1080@60" })
  })
})

describe("sesiones por defecto", () => {
  it("prioriza mobile_feed@android (sin preroll) seguida de embed, site y popout", () => {
    const empalme = new Empalme({ channel: "x" })
    created.push(empalme)
    expect(empalme.sessionsForTests.map((s) => s.type)).toEqual([
      "mobile_feed@android",
      "embed",
      "site",
      "popout",
    ])
  })
})

describe("arranque con aperturas a la vez", () => {
  const variant = (broadcastId: string, url: string) => ({
    bandwidth: 6000,
    broadcastId,
    expires: 0,
    fps: 60,
    name: "1080p60",
    resolution: "1920x1080",
    url,
    variants: [{ bandwidth: 6000, fps: 60, name: "1080p60", resolution: "1920x1080", url }],
  })

  it("solo da el canal por desconectado si lo dice Twitch, no si falla la red", async () => {
    vi.useFakeTimers()
    const abriendo = (error: Error) =>
      new Empalme({
        channel: "x",
        fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
        openSession: async () => {
          throw error
        },
        sources: ["site", "embed"],
      })
    const sinRed = abriendo(new TypeError("Failed to fetch"))
    const sinEmision = abriendo(new NotLiveError("HTTP 404"))
    created.push(sinRed, sinEmision)
    void sinRed.start()
    void sinEmision.start()
    await vi.advanceTimersByTimeAsync(10)
    expect(sinRed.status().offline).toBe(false)
    expect(sinEmision.status().offline).toBe(true)
  })

  // Con las aperturas de verdad (openVariant), que cambian el error de fetch por el suyo.
  it("tras un corte largo de red, vuelve a pedir la lista maestra a los pocos segundos", async () => {
    vi.useFakeTimers()
    const token = JSON.stringify({
      data: {
        streamPlaybackAccessToken: {
          signature: "firma",
          value: JSON.stringify({ expires: Date.now() / 1000 + 3600 }),
        },
      },
    })
    // Cuánto tarda en volver a pedirla desde que acaba el corte. fallo: lo que pasa con la petición mientras dura.
    const reabre = async (canal: string, fallo: () => Response): Promise<number> => {
      let corte = true
      let pedida = 0
      const empalme = new Empalme({
        channel: canal,
        fetch: async (input) => {
          if (String(input).startsWith("https://gql.twitch.tv")) return new Response(token)
          if (corte) return fallo()
          pedida ||= Date.now()
          return new Response("", { status: 404 })
        },
        sources: ["site", "embed"],
      })
      created.push(empalme)
      void empalme.start()
      await vi.advanceTimersByTimeAsync(65_000)
      corte = false
      const vuelta = Date.now()
      await vi.advanceTimersByTimeAsync(40_000)
      return pedida - vuelta
    }
    const sinRed = (): Response => {
      throw new TypeError("Failed to fetch")
    }
    const espera = await reabre("sinred", sinRed)
    expect(espera).toBeGreaterThanOrEqual(0)
    expect(espera).toBeLessThanOrEqual(6000)
    // Si Twitch contesta con un fallo, la espera sigue siendo larga.
    expect(await reabre("caido", () => new Response("", { status: 502 }))).toBeGreaterThan(10_000)
  })

  it("al terminar la emisión, con lo publicado, también dice que no emite", async () => {
    vi.useFakeTimers()
    let fin = false
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => {
        if (fin) throw new Error("HTTP 404")
        return playlist(100, 100, L(100, 104))
      },
      openSession: async () => {
        if (fin) throw new NotLiveError("HTTP 404")
        return variant("b1", "https://x/1.m3u8")
      },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    void empalme.start()
    await vi.advanceTimersByTimeAsync(3000)
    const { offline, published } = empalme.status()
    expect(offline).toBe(false)
    expect(published).toBeGreaterThan(0)
    fin = true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(empalme.status()).toMatchObject({ offline: true, published })
  })

  it("no da el canal por desconectado mientras otra sesión sigue abriendo", async () => {
    vi.useFakeTimers()
    let release = (): void => undefined
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: async (_channel, type) => {
        if (type !== "popout") throw new Error("HTTP 500")
        await new Promise<void>((done) => (release = done))
        return variant("b1", "https://x/popout.m3u8")
      },
      sources: ["site", "embed", "popout"],
    })
    created.push(empalme)
    void empalme.start()
    await vi.advanceTimersByTimeAsync(5000) // site y embed reintentan y vuelven a fallar
    expect(empalme.status().offline).toBe(false)
    release()
    await vi.advanceTimersByTimeAsync(10)
    expect(empalme.status()).toMatchObject({ offline: false, published: 4 })
  })

  it("no arranca desde el VOD por una sesión con anuncio mientras otra sigue abriendo", async () => {
    let release = (): void => undefined
    const vodSource: VodSource = {
      refresh: async () => undefined,
      segments: [0, 1, 2].map((k) => ({
        duration: 10,
        elapsed: 10 * k,
        map: null,
        url: `https://v/vod${k}.ts`,
      })),
    }
    const { empalme, events } = (() => {
      const events: EmpalmeEvent[] = []
      const empalme = new Empalme({
        channel: "x",
        fetchPlaylist: async (url) =>
          url.includes("site") ? playlist(0, null, A(5)) : playlist(100, 100, L(100, 104)),
        log: (e) => events.push(e),
        openSession: async (_channel, type) => {
          if (type === "embed") await new Promise<void>((done) => (release = done))
          return variant("b1", `https://x/${type}.m3u8`)
        },
        probe: probeWith(),
        sources: ["site", "embed"],
        vodSource,
      })
      created.push(empalme)
      return { empalme, events }
    })()
    void empalme.start()
    await tick()
    expect(events.some((e) => e.ev === "arranque-vod")).toBe(false)
    release()
    await empalme.waitFor(0, 1000)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104")
  })

  it("una apertura lenta con la emisión anterior no deshace el cambio de emisión", async () => {
    let releaseSite = (): void => undefined
    const events: EmpalmeEvent[] = []
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      log: (e) => events.push(e),
      openSession: async (_channel, type) => {
        if (type === "site") {
          await new Promise<void>((done) => (releaseSite = done))
          return variant("41000000099", "https://x/site.m3u8") // la emisión anterior
        }
        return variant("41000000100", "https://x/embed.m3u8")
      },
      sources: ["site", "embed"],
    })
    created.push(empalme)
    void empalme.start()
    await empalme.waitFor(0, 1000)
    releaseSite()
    await tick()
    expect(events.some((e) => e.ev === "nueva-emision")).toBe(false)
    expect(empalme.sessionsForTests[0]?.state).toBe("error") // se reintentará
    expect(empalme.publishedForTests.length).toBe(4)
  })
})

describe("emisión nueva", () => {
  it("reinicia la línea de tiempo, reabre las otras sesiones y descarta sus respuestas antiguas", () => {
    const { empalme, sessions, events } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(5000, 5000, L(5000, 5004)))
    empalme.receive(embed, playlist(5000, 5000, L(5000, 5004)))
    empalme.receive(site, playlist(0, 0, L(0, 3)))
    expect(events.some((e) => e.ev === "nueva-emision")).toBe(true)
    expect(embed.state).toBe("error")
    expect(embed.url).toBeNull()
    // Una respuesta de embed pedida antes del reinicio (generación anterior) no se publica.
    empalme.receive(embed, playlist(5001, 5001, L(5001, 5008)), -1)
    expect(shape(empalme.publishedForTests).endsWith("0D 1 2 3")).toBe(true)
  })

  // Al acabar un anuncio, la lista lleva otra LIVE-SEQUENCE para el tramo de después (29 oct, opoartstudy).
  it("la LIVE-SEQUENCE del tramo de después de un anuncio no renumera el de antes", () => {
    const { empalme, sessions, events } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(100, 100, L(100, 104)))
    empalme.receive(embed, playlist(0, 100, L(100, 104)))
    empalme.receive(
      embed,
      playlist(1, 101, [...L(101, 105), ["D"], ...A(3), ["D"], ["S", 110], ["p", 110]]),
    )
    expect(events.filter((e) => e.ev === "nueva-numeracion" || e.ev === "url-distinta")).toEqual([])
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 105")
  })

  // Visto el 29 de octubre en opoartstudy: la sesión que tuvo un anuncio de entrada (y numera desde 0) entra en otro, y
  // esa lista trae LIVE-SEQUENCE 0. Se reiniciaba la línea de tiempo y el vídeo saltaba 30-40 s.
  it("una lista que entra en anuncio con LIVE-SEQUENCE 0 no es una emisión nueva", () => {
    const { empalme, sessions, events } = make({ sources: ["site", "embed"] })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(5000, 5000, L(5000, 5004)))
    empalme.receive(embed, playlist(0, null, A(3)))
    empalme.receive(embed, playlist(0, 5003, [...A(3), ["D"], ...L(5003, 5006)]))
    empalme.receive(embed, playlist(6, 0, [...L(5006, 5008), ["D"], ...A(2)]))
    expect(events.some((e) => e.ev === "nueva-emision")).toBe(false)
    expect(shape(empalme.publishedForTests)).toBe("5001 5002 5003 5004 5005 5006 5007 5008")
  })
})

describe("relleno con el VOD", () => {
  const vodOf = (count: number): { segments: VodSegment[]; refresh: () => Promise<void> } => ({
    refresh: async () => undefined,
    segments: Array.from({ length: count }, (_, k) => ({
      duration: 10,
      elapsed: k * 10,
      map: null,
      url: `https://v/vod${k}.ts`,
    })),
  })
  const pause = async (options: Partial<EmpalmeOptions>, vodSource: ReturnType<typeof vodOf>) => {
    const made = make({ sources: ["embed"], vodSource, ...options })
    const [embed] = made.sessions
    if (embed === undefined) throw new Error("sin sesiones")
    made.empalme.receive(embed, playlist(100, 100, L(100, 104)))
    made.empalme.receive(embed, playlist(100, 100, [...L(100, 104), ["D"], ...A(3)]))
    made.empalme.receive(embed, playlist(105, null, A(16)))
    await tick()
    return { ...made, embed }
  }

  it("rellena una pausa global y vuelve al directo exacto (bordes alineados)", async () => {
    const { empalme, embed } = await pause({ probe: probeWith(0) }, vodOf(4))
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120 121 122 123 124")
  })

  it("si falla una lectura del reloj al volver, no repite los segundos ya cubiertos por el VOD", async () => {
    const time = probeWith(0)
    let failed = false
    const { empalme, embed } = await pause(
      {
        probe: async (url) => {
          if (!failed && url.includes("u117.ts")) {
            failed = true
            throw new Error("no llegó la cabecera")
          }
          return time(url)
        },
      },
      vodOf(4),
    )
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(failed).toBe(true)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120 121 122 123 124")
  })

  it("una actualización fallida de la lista no descarta el punto de vuelta", async () => {
    const vod = vodOf(4)
    const { empalme, embed, events } = await pause({ probe: probeWith(0) }, vod)
    vod.refresh = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("sin lista"))
    await tick()
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(events.filter((e) => e.ev === "relleno-reintento")).toHaveLength(1)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120 121 122 123 124")
  })

  it("si tampoco responde al reintento, deja paso al directo", async () => {
    const vod = vodOf(4)
    const { empalme, embed, events } = await pause({ probe: probeWith(0) }, vod)
    vod.refresh = vi.fn(async () => {
      throw new Error("sin lista")
    })
    await tick()
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(vod.refresh).toHaveBeenCalledTimes(2)
    expect(events.filter((e) => e.ev === "relleno-error")).toHaveLength(1)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120D 121 122 123 124")
  })

  it("si no se puede leer el reloj de vídeo en ningún intento, descarta el solapamiento por la hora", async () => {
    const time = probeWith(0)
    const { empalme, embed, events } = await pause(
      {
        probe: async (url) => {
          if (url.includes("u117.ts")) throw new Error("sin reloj")
          return time(url)
        },
      },
      vodOf(4),
    )
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(events.filter((e) => e.ev === "relleno-error")).toHaveLength(1)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120D 121 122 123 124")
  })

  it("con el recorte comprobado entra sin repetir ni saltar", async () => {
    const { empalme, embed } = await pause(
      { probe: probeWith(4), vodTrimmer: async (_url, from) => from },
      vodOf(4),
    )
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V V 122 123 124")
  })

  it("si el recorte no se puede comprobar, anuncia el salto", async () => {
    const { empalme, embed, events } = await pause(
      { probe: probeWith(4), vodTrimmer: async () => null },
      vodOf(4),
    )
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(events.some((e) => e.ev === "recorte-fallido")).toBe(true)
    expect(shape(empalme.publishedForTests)).toContain("VD")
  })

  it("si el directo vuelve por delante, espera al siguiente trozo del VOD y vuelve exacto", async () => {
    const vod = vodOf(3)
    const { empalme, embed } = await pause({ probe: probeWith(0) }, vod)
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V") // esperando
    vod.segments.push({ duration: 10, elapsed: 30, map: null, url: "https://v/vod3.ts" })
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V V 120 121 122 123 124")
  })

  it("si todas las sesiones arrancan con anuncio, empieza en el VOD y vuelve al directo exacto", async () => {
    // Con la hora que trae la lista del VOD: el trozo k empieza donde el índice 100 + 5k.
    const vod = vodOf(4)
    for (const [k, segment] of vod.segments.entries())
      vod.segments[k] = { ...segment, pdt: t(100 + 5 * k) }
    const probe = vi.fn(probeWith(0))
    const { empalme, events, sessions } = make({
      probe,
      sources: ["site", "embed"],
      vodSource: vod,
    })
    const [site, embed] = sessions
    if (site === undefined || embed === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(50, null, A(5)))
    await tick()
    expect(empalme.publishedForTests).toHaveLength(0) // embed aún no ha dado su lista
    empalme.receive(embed, playlist(70, null, A(5)))
    await tick()
    // Dos trozos antes del final del VOD (1020-1040), con su hora.
    expect(shape(empalme.publishedForTests)).toBe("V V")
    expect(empalme.publishedForTests.map((o) => o.pdt)).toEqual([t(110), t(115)])
    expect(probe).not.toHaveBeenCalled()
    expect(empalme.status().filling).toBe(true)
    // Acaba el anuncio de entrada de site: su directo llega al final de lo publicado (1040 = índice 120).
    empalme.receive(site, playlist(55, 110, [...A(5), ["D"], ...L(110, 125)]))
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("V V 120 121 122 123 124 125")
    expect(probe).toHaveBeenCalledWith("https://v/vod2.ts", null)
    expect(probe).toHaveBeenCalledTimes(2)
    // La hora sigue sin saltos del VOD al directo.
    expect(empalme.publishedForTests.at(2)?.pdt).toBe(t(120))
    expect(events.find((e) => e.ev === "relleno-fin")).toMatchObject({ saltoS: 0, seq: 120 })
    expect(events.some((e) => e.ev === "arranque-vod")).toBe(true)
  })

  it("al reintentar la vuelta, una lectura del VOD en vuelo solo corrige el reloj una vez", async () => {
    vi.useFakeTimers()
    const time = probeWith(0)
    let failed = false
    let resume: (() => void) | undefined
    const waiting = new Promise<void>((done) => {
      resume = done
    })
    const { empalme, sessions } = make({
      probe: async (url) => {
        if (url.includes("vod2.ts")) await waiting
        else if (!failed) {
          failed = true
          throw new Error("sin reloj del directo")
        }
        return time(url)
      },
      sources: ["site"],
      vodSource: vodOf(4),
    })
    const [site] = sessions
    if (!site) throw new Error("sin sesión")
    empalme.receive(site, playlist(50, null, A(5)))
    await vi.advanceTimersByTimeAsync(5)
    empalme.receive(site, playlist(55, 110, [...A(5), ["D"], ...L(110, 125)]))
    await vi.advanceTimersByTimeAsync(5)
    expect(failed).toBe(true)
    expect(shape(empalme.publishedForTests)).toBe("V V")
    resume?.()
    await vi.advanceTimersByTimeAsync(5)
    expect(shape(empalme.publishedForTests)).toBe("V V 120 121 122 123 124 125")
  })

  it("si el directo reaparece adelantado, conserva la hora al publicar más VOD y solo lo mide una vez", async () => {
    vi.useFakeTimers()
    const vod = vodOf(4)
    const probe = vi.fn(probeWith(4))
    const { empalme, sessions, events } = make({
      fillPollMs: 500,
      probe,
      sources: ["site"],
      vodSource: { ...vod, recordedAt: Date.parse(t(100)) },
    })
    const [site] = sessions
    if (!site) throw new Error("sin sesión")
    empalme.receive(site, playlist(50, null, A(5)))
    await vi.advanceTimersByTimeAsync(0)
    expect(probe).not.toHaveBeenCalled()
    // Con 4 s de diferencia, el VOD llega al PTS 1044 y el directo vuelve en el 1050.
    empalme.receive(site, playlist(55, 125, [...A(5), ["D"], ...L(125, 130)]))
    await vi.advanceTimersByTimeAsync(500)
    expect(shape(empalme.publishedForTests)).toBe("V V")
    vod.segments.push({ duration: 10, elapsed: 40, map: null, url: "https://v/vod4.ts" })
    await vi.advanceTimersByTimeAsync(500)
    expect(shape(empalme.publishedForTests)).toBe("V V V 127 128 129 130")
    expect(empalme.publishedForTests.slice(0, 3).map((o) => o.pdt)).toEqual([
      t(110),
      t(115),
      t(120),
    ])
    expect(events.find((e) => e.ev === "relleno-fin")).toMatchObject({ saltoS: 0, seq: 127 })
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it("publica la lista recién leída al arrancar en el VOD y vuelve a pedirla en el siguiente sondeo", async () => {
    vi.useFakeTimers()
    const vod = { ...vodOf(4), refresh: vi.fn(async () => undefined) }
    const { empalme, sessions } = make({
      fillPollMs: 500,
      probe: probeWith(0),
      sources: ["site"],
      vodSource: vod,
    })
    const [site] = sessions
    if (!site) throw new Error("sin sesión")
    empalme.receive(site, playlist(50, null, A(5)))
    await vi.advanceTimersByTimeAsync(0)
    expect(shape(empalme.publishedForTests)).toBe("V V")
    expect(vod.refresh).toHaveBeenCalledTimes(1)
    vod.segments.push({ duration: 10, elapsed: 40, map: null, url: "https://v/vod4.ts" })
    await vi.advanceTimersByTimeAsync(500)
    expect(shape(empalme.publishedForTests)).toBe("V V V")
    expect(vod.refresh).toHaveBeenCalledTimes(2)
  })

  it("al empezar en el VOD sin hora en su lista, la saca de cuándo empezó a grabarse; sin eso, sin hora", async () => {
    const start = async (vodSource: VodSource) => {
      const { empalme, sessions } = make({ probe: probeWith(0), sources: ["site"], vodSource })
      const [site] = sessions
      if (site === undefined) throw new Error("sin sesiones")
      empalme.receive(site, playlist(50, null, A(5)))
      await tick()
      return empalme.publishedForTests.map((o) => o.pdt)
    }
    const grabado = Date.parse(t(100)) + 2000 // ~2 s por detrás, como en Twitch
    expect(await start({ ...vodOf(4), recordedAt: grabado })).toEqual([
      new Date(grabado + 20_000).toISOString(),
      new Date(grabado + 30_000).toISOString(),
    ])
    expect(await start(vodOf(4))).toEqual([null, null])
  })

  it("si el directo vuelve antes de publicar ningún trozo del VOD, no cuenta como relleno", async () => {
    let release: () => void = () => undefined
    const vod = vodOf(4)
    const vodSource: VodSource = {
      refresh: () => new Promise<void>((done) => (release = done)),
      segments: vod.segments,
    }
    const { empalme, sessions } = make({ probe: probeWith(0), sources: ["site"], vodSource })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(50, null, A(5)))
    await tick()
    // Mientras se lee el VOD, acaba el anuncio y el directo ya cubre el punto de arranque (1020 = índice 110).
    empalme.receive(site, playlist(55, 110, [...A(5), ["D"], ...L(110, 115)]))
    release()
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("110 111 112 113 114 115")
    // La primera pausa global real seguirá esperando la holgura.
    expect(empalme.status().vodFills).toBe(0)
  })

  it("si el VOD va tan atrasado que no alcanza el directo, acaba saltando a él", async () => {
    // Con el reloj de verdad, un equipo lento agotaba el plazo antes del trozo nuevo del VOD (falló en la CI).
    vi.useFakeTimers()
    const vod = vodOf(4)
    const { empalme, sessions } = make({
      probe: probeWith(0),
      returnAheadMaxMs: 1000,
      sources: ["site"],
      vodSource: vod,
    })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(50, null, A(5)))
    await vi.advanceTimersByTimeAsync(30)
    expect(shape(empalme.publishedForTests)).toBe("V V")
    // El directo que se conserva empieza mucho después del VOD (1400 frente a 1040).
    empalme.receive(site, playlist(55, 300, [...A(5), ["D"], ...L(300, 305)]))
    await vi.advanceTimersByTimeAsync(30)
    // Dentro del plazo, publica el trozo que llega del VOD en vez de saltar.
    vod.segments.push({ duration: 10, elapsed: 40, map: null, url: "https://v/vod4.ts" })
    await vi.advanceTimersByTimeAsync(30)
    expect(shape(empalme.publishedForTests)).toBe("V V V")
    // Agotado el plazo, salta al directo.
    await vi.advanceTimersByTimeAsync(1000)
    expect(shape(empalme.publishedForTests)).toBe("V V V 300D 301 302 303 304 305")
  })

  it("sin VOD (modo directo), espera a que acabe el anuncio de entrada", async () => {
    const { empalme, sessions } = make({ probe: probeWith(0), sources: ["site"], vod: false })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesiones")
    empalme.receive(site, playlist(50, null, A(5)))
    await tick()
    expect(empalme.publishedForTests).toHaveLength(0)
    empalme.receive(site, playlist(55, 110, [...A(5), ["D"], ...L(110, 115)]))
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("112 113 114 115")
  })

  it("no suelta el primer trozo del VOD hasta tener el siguiente (una sola parada)", async () => {
    const vod = vodOf(2) // trozos 0 y 1: el cursor (1010) está al principio del 1 y aún no hay 2
    const { empalme } = await pause({ probe: probeWith(0) }, vod)
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104")
    vod.segments.push({ duration: 10, elapsed: 20, map: null, url: "https://v/vod2.ts" })
    await tick()
    expect(shape(empalme.publishedForTests)).toBe("101 102 103 104 V V")
  })

  it("solo espera esa holgura en el primer relleno de la visita", async () => {
    const vod = vodOf(4)
    const { empalme, embed } = await pause({ probe: probeWith(0) }, vod)
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    expect(empalme.status().vodFills).toBe(1)
    // Segunda pausa global (cursor 1050): el VOD solo cubre 10 s por delante, menos que un trozo más la holgura, y
    // aun así se publica, porque el reproductor ya conserva el margen del primer relleno.
    empalme.receive(embed, playlist(117, 117, [...L(117, 124), ["D"], ...A(3)]))
    empalme.receive(embed, playlist(125, null, A(16)))
    vod.segments.push({ duration: 10, elapsed: 40, map: null, url: "https://v/vod4.ts" })
    vod.segments.push({ duration: 10, elapsed: 50, map: null, url: "https://v/vod5.ts" })
    await tick()
    expect(shape(empalme.publishedForTests).endsWith("124 V")).toBe(true)
  })

  it("una visita nueva al mismo empalme vuelve a esperar la holgura", async () => {
    const vod = vodOf(4)
    const { empalme, embed } = await pause({ probe: probeWith(0) }, vod)
    empalme.receive(embed, playlist(110, 117, [...A(5), ["D"], ...L(117, 124)]))
    await tick()
    empalme.newVisit() // otro reproductor, que arranca con el margen corto
    empalme.receive(embed, playlist(117, 117, [...L(117, 124), ["D"], ...A(3)]))
    empalme.receive(embed, playlist(125, null, A(16)))
    vod.segments.push({ duration: 10, elapsed: 40, map: null, url: "https://v/vod4.ts" })
    vod.segments.push({ duration: 10, elapsed: 50, map: null, url: "https://v/vod5.ts" })
    await tick()
    expect(shape(empalme.publishedForTests).endsWith("124")).toBe(true)
    vod.segments.push({ duration: 10, elapsed: 60, map: null, url: "https://v/vod6.ts" })
    await tick()
    expect(shape(empalme.publishedForTests)).toMatch(/124 V V$/) // con la holgura, el retenido y el siguiente
  })

  it("un relleno anulado por una emisión nueva ya no publica", async () => {
    let release: () => void = () => undefined
    const vodSource: VodSource = {
      refresh: () => new Promise<void>((done) => (release = done)),
      segments: [{ duration: 10, elapsed: 0, map: null, url: "https://v/vod1.ts" }],
    }
    const {
      empalme,
      sessions,
      events: eventsLog,
    } = make({ probe: probeWith(0), sources: ["embed"], vodSource })
    const [embed] = sessions
    if (embed === undefined) throw new Error("sin sesiones")
    empalme.receive(embed, playlist(5000, 5000, L(5000, 5004)))
    empalme.receive(embed, playlist(5005, null, A(16)))
    await tick()
    empalme.receive(embed, playlist(0, 0, L(0, 3))) // emisión nueva mientras el relleno espera al VOD
    release()
    await tick()
    expect(eventsLog.some((e) => e.ev === "nueva-emision")).toBe(true)
    expect(empalme.publishedForTests.some((o) => o.source === "vod")).toBe(false)
  })
})

// El DNS de los fragmentos de Twitch tarda ~0,3 s (REN-3): con la lista ya se sabe el host.
describe("la conexión de los fragmentos, por adelantado", () => {
  const conFetch = () => {
    const fetchMock = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(null)),
    )
    const { empalme, sessions } = make({ fetch: fetchMock as typeof fetch, sources: ["site"] })
    const site = sessions[0]
    if (site === undefined) throw new Error("sin sesión")
    return { empalme, fetchMock, site }
  }

  it("pide la cabecera de un fragmento ya hecho, una vez por host", () => {
    const { empalme, fetchMock, site } = conFetch()
    empalme.receive(site, playlist(100, 100, [...L(100, 103), ["p", 104]]))
    empalme.receive(site, playlist(101, 101, [...L(101, 104), ["p", 105]]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://x/u103.ts?s=100")
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("HEAD")
  })

  it("con solo anuncios no pide nada: su host no es el de los fragmentos", () => {
    const { empalme, fetchMock, site } = conFetch()
    empalme.receive(site, playlist(0, null, A(3)))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("si falla, no pasa nada: el fragmento hará lo de siempre", async () => {
    const { empalme, fetchMock, site } = conFetch()
    fetchMock.mockRejectedValueOnce(new Error("sin red"))
    empalme.receive(site, playlist(100, 100, L(100, 103)))
    await tick()
    expect(empalme.publishedForTests.length).toBeGreaterThan(0)
  })
})

describe("arranque rápido y ABR en caliente", () => {
  const variants = [
    {
      bandwidth: 3_500_000, // Twitch miente a la baja para 1080p60
      codecs: "avc1.64002A,mp4a.40.2",
      fps: 60,
      name: "1080p60",
      resolution: "1920x1080",
      url: "https://v.example/1080.m3u8",
    },
    {
      bandwidth: 1_100_000,
      codecs: "avc1.4D401F,mp4a.40.2",
      fps: 30,
      name: "480p30",
      resolution: "852x480",
      url: "https://v.example/480.m3u8",
    },
    {
      bandwidth: 500_000,
      codecs: "avc1.4D401E,mp4a.40.2",
      fps: 30,
      name: "360p30",
      resolution: "640x360",
      url: "https://v.example/360.m3u8",
    },
  ]

  it("pasa de vídeo a audio y vuelve con una sola maestra vigente, sin cruzar las sesiones", async () => {
    vi.useFakeTimers()
    const audio = {
      bandwidth: 160_000,
      fps: 0,
      name: "audio_only",
      resolution: "audio_only",
      url: "https://v.example/audio.m3u8",
    }
    const openSession = vi.fn(async () => ({
      ...audio,
      audio,
      broadcastId: "1",
      expires: Date.now() / 1000 + 65,
      variants,
      fps: 30,
      name: "480p30",
      resolution: "852x480",
      url: "https://v.example/480.m3u8",
    }))
    const fetchPlaylist = vi.fn(async (_url: string) => playlist(100, 100, L(100, 103)))
    const options = {
      channel: "x",
      openSession,
      fetchPlaylist,
      sources: ["mobile_feed@android", "embed"],
      staggerBackups: true,
    }
    const video = new Empalme(options)
    const hidden = new Empalme({ ...options, want: audio })
    const visible = new Empalme(options)
    created.push(video, hidden, visible)
    await video.start()
    await vi.advanceTimersByTimeAsync(50)
    expect(video.forHandoff(null)).toBeUndefined()
    const handoff = video.forHandoff(audio)
    expect(handoff?.url).toBe(audio.url)
    await hidden.start(false, handoff)
    await vi.advanceTimersByTimeAsync(50)
    const wanted = { fps: 30, resolution: "640x360" }
    await visible.start(false, hidden.forHandoff(wanted))
    await vi.advanceTimersByTimeAsync(50)
    expect(fetchPlaylist.mock.calls.map(([url]) => url)).toEqual([
      "https://v.example/480.m3u8",
      audio.url,
      "https://v.example/360.m3u8",
    ])
    expect(openSession).toHaveBeenCalledTimes(1)
    hidden.stop()
    expect(hidden.forHandoff(wanted)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(5100)
    expect(video.forHandoff(audio)).toBeUndefined()
    expect(openSession.mock.calls.length).toBeGreaterThan(1)
  })

  it("si falla la lista reutilizada, abre las sesiones de apoyo sin esperar", async () => {
    vi.useFakeTimers()
    const audio = {
      bandwidth: 160_000,
      fps: 0,
      name: "audio_only",
      resolution: "audio_only",
      url: "https://v.example/antigua.m3u8",
    }
    const handoff = { ...audio, audio, broadcastId: "1", expires: 9_999_999_999, variants }
    const openSession = vi.fn(async (_ch: string, type: string) => ({
      ...handoff,
      url: `https://v.example/${type}.m3u8`,
    }))
    const empalme = new Empalme({
      channel: "x",
      want: audio,
      openSession,
      fetchPlaylist: async (url) => {
        if (url === audio.url) throw new Error("HTTP 403")
        return playlist(100, 100, L(100, 103))
      },
      sources: ["mobile_feed@android", "embed"],
      staggerBackups: true,
    })
    created.push(empalme)
    await empalme.start(false, handoff)
    await vi.advanceTimersByTimeAsync(100)
    expect(openSession.mock.calls.map(([, type]) => type)).toEqual(["embed"])
    expect(empalme.lastPublished()).not.toBeNull()
    expect(empalme.forHandoff(null)).toBeUndefined()
  })

  it("staggerBackups abre primero la sesión principal y escalona los respaldos tras empezar el directo", async () => {
    vi.useFakeTimers()
    const opened: string[] = []
    const empalme = new Empalme({
      channel: "x",
      openSession: async (_ch, type) => {
        opened.push(type)
        return {
          bandwidth: 1_400_000,
          broadcastId: "1",
          expires: 9_999_999_999,
          fps: 30,
          name: "480p30",
          resolution: "852x480",
          url: `https://v.example/${type}.m3u8`,
          variants,
        }
      },
      fetchPlaylist: async () => playlist(100, 100, L(100, 103)),
      sources: ["mobile_feed@android", "embed", "site"],
      staggerBackups: true,
    })
    created.push(empalme)
    await empalme.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(opened).toEqual(["mobile_feed@android"])
    // Tras el plazo de estabilización (4,5 s) + escalón (1,2 s) se abren los respaldos.
    await vi.advanceTimersByTimeAsync(6000)
    expect(opened).toEqual(["mobile_feed@android", "embed", "site"])
  })

  it.each(["normal", "anuncio", "lenta", "en curso"])(
    "al precalentar una sesión %s, espera al clic para abrir los respaldos y bajar vídeo",
    async (estado) => {
      vi.useFakeTimers()
      const opened: string[] = []
      const video: string[] = []
      const fetchVod = vi.fn(
        async (_url: string | URL | Request) => new Response(null, { status: 500 }),
      )
      const consultasVod = () => fetchVod.mock.calls.filter(([url]) => String(url).includes("gql."))
      const empalme = new Empalme({
        channel: "x",
        deferVod: true,
        fetch: fetchVod,
        onPrefetchSegment: (url) => {
          video.push(url)
        },
        openSession: async (_ch, type) => {
          opened.push(type)
          if (estado === "lenta" && type === "site")
            await new Promise((done) => setTimeout(done, 20_000))
          const first = variants[0]
          if (!first) throw new Error("sin variante")
          return {
            ...first,
            broadcastId: "1",
            expires: 9_999_999_999,
            url: `https://v.example/${type}.m3u8`,
            variants,
          }
        },
        fetchPlaylist: async (url) => {
          if (estado === "en curso") await new Promise((done) => setTimeout(done, 200))
          return estado === "anuncio" && url.includes("site")
            ? playlist(100, null, A(3))
            : playlist(100, 100, L(100, 103))
        },
        sources: ["site", "embed"],
        staggerBackups: true,
        vod: true,
      })
      created.push(empalme)
      await empalme.start(true)
      await vi.advanceTimersByTimeAsync(estado === "en curso" ? 50 : 8000)
      expect(opened).toEqual(["site"])
      expect(video).toEqual([])
      // Si la primaria ya devolvió anuncio al pasar el ratón, se adelanta la consulta del VOD (sin vídeo ni respaldos).
      expect(consultasVod()).toHaveLength(estado === "anuncio" ? 1 : 0)
      empalme.prepareSegment()
      empalme.prepareSegment()
      await vi.advanceTimersByTimeAsync(250)
      expect(video).toHaveLength(estado === "anuncio" || estado === "lenta" ? 0 : 1)
      expect(opened).toEqual(["site"])
      expect(consultasVod()).toHaveLength(estado === "anuncio" ? 1 : 0)
      empalme.newVisit()
      // Si al pulsar ya conocemos la pausa, el VOD ya estaba pedido (sin duplicar la consulta).
      expect(consultasVod()).toHaveLength(estado === "anuncio" ? 1 : 0)
      await vi.advanceTimersByTimeAsync(250)
      expect(video).toHaveLength(1)
      if (estado === "anuncio" || estado === "lenta") expect(opened).toEqual(["site", "embed"])
      await vi.advanceTimersByTimeAsync(5000)
      expect(opened).toEqual(["site", "embed"])
      expect(video).toHaveLength(1)
    },
  )

  it("staggerBackups abre los respaldos al instante si la sesión principal entra en anuncio", async () => {
    vi.useFakeTimers()
    const opened: string[] = []
    const empalme = new Empalme({
      channel: "x",
      openSession: async (_ch, type) => {
        opened.push(type)
        return {
          bandwidth: 1_400_000,
          broadcastId: "1",
          expires: 9_999_999_999,
          fps: 30,
          name: "480p30",
          resolution: "852x480",
          url: `https://v.example/${type}.m3u8`,
          variants,
        }
      },
      fetchPlaylist: async (u) =>
        u.includes("mobile_feed") ? playlist(100, null, A(3)) : playlist(100, 100, L(100, 103)),
      sources: ["mobile_feed@android", "embed", "site"],
      staggerBackups: true,
    })
    created.push(empalme)
    await empalme.start()
    await vi.advanceTimersByTimeAsync(50)
    expect(opened).toEqual(["mobile_feed@android", "embed", "site"])
  })

  it("masterPlaylist coloca preferId primero y aplica suelos realistas de BANDWIDTH", async () => {
    const empalme = new Empalme({
      channel: "x",
      openSession: async () => ({
        bandwidth: 1_400_000,
        broadcastId: "1",
        expires: 9_999_999_999,
        fps: 30,
        name: "480p30",
        resolution: "852x480",
        url: "https://v.example/480.m3u8",
        variants,
      }),
      fetchPlaylist: async () => playlist(100, 100, L(100, 103)),
      sources: ["mobile_feed@android"],
    })
    created.push(empalme)
    await empalme.start()
    const master = empalme.masterPlaylist((v) => `/live?q=${v.resolution}@${v.fps}`, "852x480@30")
    expect(master).not.toBeNull()
    const urls = master?.split("\n").filter((l) => l.startsWith("/live")) ?? []
    expect(urls[0]).toBe("/live?q=852x480@30")
    expect(master).toContain("BANDWIDTH=6800000")
    expect(master).toContain("BANDWIDTH=1400000")
    expect(master).toContain("BANDWIDTH=650000")
  })

  it.each([
    { disponible: true, pista: "1920x1080@60", primera: "852x480" },
    { disponible: false, pista: "1920x1080@60", primera: "1920x1080" },
    { disponible: true, pista: "640x360@30", primera: "640x360" },
  ])(
    "la primera maestra aprovecha la precarga si sigue disponible y cabe ($pista, $disponible)",
    async ({ disponible, pista, primera }) => {
      vi.useFakeTimers()
      const cargar = vi.fn(() => () => disponible)
      const firstVideo = variants[1]
      if (!firstVideo) throw new Error("sin variante de 480p")
      const empalme = new Empalme({
        channel: "x",
        onPrefetchSegment: cargar,
        staggerBackups: true,
        openSession: async () => ({
          ...firstVideo,
          broadcastId: "1",
          expires: 9_999_999_999,
          variants,
        }),
        fetchPlaylist: async () => playlist(100, 100, L(100, 103)),
        sources: ["site", "embed"],
      })
      created.push(empalme)
      await empalme.start(true)
      await vi.advanceTimersByTimeAsync(100)
      empalme.prepareSegment()
      empalme.newVisit()
      expect(cargar).toHaveBeenCalledOnce()
      const first = (hint: string) =>
        empalme
          .masterPlaylist((v) => v.resolution, hint)
          ?.split("\n")
          .find((l) => !l.startsWith("#"))
      expect(first(pista)).toBe(primera)
      empalme.newVisit()
      expect(first("1920x1080@60")).toBe("1920x1080")
    },
  )

  it("switchQuality cambia de variante sin reabrir sesiones, conserva MEDIA-SEQUENCE y publica la ventana completa", async () => {
    let opens = 0
    const empalme = new Empalme({
      channel: "x",
      openSession: async () => {
        opens++
        return {
          bandwidth: 1_400_000,
          broadcastId: "1",
          expires: 9_999_999_999,
          fps: 30,
          name: "480p30",
          resolution: "852x480",
          url: "https://v.example/480.m3u8",
          variants,
        }
      },
      fetchPlaylist: async (u) =>
        u.includes("1080") ? playlist(100, 100, L(100, 106)) : playlist(100, 100, L(100, 104)),
      sources: ["mobile_feed@android"],
      want: { fps: 30, resolution: "852x480" },
    })
    created.push(empalme)
    await empalme.start()
    await tick()
    const before = empalme.publishedForTests.map((o) => ({ n: o.n, seq: o.seq }))
    expect(before.length).toBeGreaterThan(0)
    expect(opens).toBe(1)

    const switched = empalme.switchQuality({ fps: 60, resolution: "1920x1080" })
    expect(switched).toBe(true)
    expect(empalme.cachedPlaylistFor("852x480@30")).toContain("#EXTM3U")
    await tick()
    expect(opens).toBe(1) // cero llamadas nuevas a openSession (sin GQL ni usher)
    const after = empalme.publishedForTests
    // La numeración n sigue alineada con el seq anterior (sin saltos hacia atrás) e incluye el principio de la ventana.
    const anchor = before.at(-1)
    const sameSeq = after.find((o) => o.seq === anchor?.seq)
    expect(sameSeq?.n).toBe(anchor?.n)
    expect(after[0]?.seq).toBe(before[0]?.seq)
  })

  it("al recuperar una calidad mantiene las rutas ya publicadas, aunque cambie la lista de Twitch", async () => {
    vi.useFakeTimers()
    const low = { fps: 30, resolution: "852x480" }
    let path = "inicial"
    const empalme = new Empalme({
      channel: "x",
      fetchPlaylist: async () => {
        const from = path === "hueco" ? 110 : 100
        const to = path === "inicial" ? 104 : path === "hueco" || path === "final" ? 114 : 106
        return playlist(from, from, L(from, to)).replaceAll("https://x/", `https://x/${path}/`)
      },
      openSession: async () => ({
        ...low,
        bandwidth: 1_100_000,
        broadcastId: "1",
        expires: 9_999_999_999,
        name: "480p30",
        url: "https://v.example/480.m3u8",
        variants,
      }),
      sources: ["site"],
      want: low,
    })
    created.push(empalme)
    await empalme.start()
    await vi.advanceTimersByTimeAsync(0)
    const first = empalme.publishedForTests.slice()
    expect(first).toHaveLength(4)
    path = "alta"
    empalme.switchQuality({ fps: 60, resolution: "1920x1080" })
    await vi.advanceTimersByTimeAsync(0)
    expect(empalme.publishedForTests[0]?.url).toContain("/alta/")
    // Servir la petición en vuelo una única vez no borra el historial de rutas.
    expect(empalme.cachedPlaylistFor("852x480@30")).toContain("/inicial/")
    expect(empalme.cachedPlaylistFor("852x480@30")).toBeNull()
    await vi.advanceTimersByTimeAsync(3000)
    path = "nueva"
    empalme.switchQuality(low)
    await vi.advanceTimersByTimeAsync(0)
    for (const old of first) {
      expect(empalme.publishedForTests.find((s) => s.n === old.n)?.url).toBe(old.url)
    }
    expect(empalme.publishedForTests.at(-1)?.url).toContain("/nueva/")
    // Tras un hueco, 110 ya no está a diez números de 100. La variante que sí trae lo que
    // faltaba no puede rellenar ese hueco hacia atrás con números ya usados.
    path = "hueco"
    await vi.advanceTimersByTimeAsync(2100)
    const gap = empalme.publishedForTests.find((s) => s.discontinuity)
    expect(gap?.seq).toBe(110)
    path = "final"
    empalme.switchQuality({ fps: 60, resolution: "1920x1080" })
    await vi.advanceTimersByTimeAsync(0)
    expect(empalme.publishedForTests[0]).toMatchObject({ n: gap?.n, seq: 110 })
    expect(empalme.playlist()).toContain("#EXT-X-DISCONTINUITY-SEQUENCE:1")
  })

  it("precarga una sola vez el fragmento en el que va a empezar el reproductor", () => {
    const prefetched: string[] = []
    const { empalme, sessions } = make({
      onPrefetchSegment: (url) => {
        prefetched.push(url)
      },
      sources: ["site"],
    })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesión")
    empalme.receive(site, playlist(100, 100, [...L(100, 103), ["p", 104]]))
    expect(empalme.playlist()).toContain("#EXT-X-START:TIME-OFFSET=-5.000")
    expect(prefetched).toEqual(["https://x/u102.ts?s=100"])
    empalme.receive(site, playlist(101, 101, [...L(101, 104), ["p", 105]]))
    expect(prefetched).toHaveLength(1)
  })

  it("Media3 empieza en el penúltimo aunque esté en curso y respeta el margen de Sin paradas", () => {
    for (const [seconds, offset, file] of [
      [null, "3.999", "pf115.ts"],
      [24, "24.000", "u105.ts?s=100"],
    ] as const) {
      const prefetch = vi.fn()
      const { empalme, sessions } = make({
        onPrefetchSegment: prefetch,
        sources: ["site"],
        startAtKeyframe: true,
        startBackSeconds: seconds,
      })
      const [site] = sessions
      if (site === undefined) throw new Error("sin sesión")
      empalme.receive(site, playlist(100, 100, [...L(100, 114), ["p", 115], ["p", 116]]))
      // Al volver del audio se puede necesitar una hora de antes de la parada.
      expect(empalme.publishedForTests[0]?.seq).toBe(100)
      expect(empalme.playlist()).toContain(`#EXT-X-START:TIME-OFFSET=-${offset}`)
      expect(prefetch).toHaveBeenCalledWith(`https://x/${file}`, null)
    }
  })

  it("switchQuality no interrumpe un relleno VOD activo y mantiene las discontinuidades monótonas", async () => {
    const vodSource: VodSource = {
      recordedAt: Date.parse(t(100)),
      refresh: async () => undefined,
      segments: [
        { duration: 10, elapsed: 0, map: null, pdt: t(100), url: "https://v.example/vod0.ts" },
        { duration: 10, elapsed: 10, map: null, pdt: t(105), url: "https://v.example/vod1.ts" },
      ],
    }
    const { empalme, sessions } = make({
      probe: probeWith(),
      sources: ["site"],
      vod: true,
      vodSource,
      want: { fps: 30, resolution: "852x480" },
    })
    const [site] = sessions
    if (site === undefined) throw new Error("sin sesión")
    empalme.receive(site, playlist(100, 100, L(100, 103)))
    empalme.receive(site, playlist(104, null, A(3)))
    await tick()
    expect(empalme.status().filling).toBe(true)
    const beforeLen = empalme.publishedForTests.length
    expect(empalme.switchQuality({ fps: 60, resolution: "1920x1080" })).toBe(false)
    expect(empalme.publishedForTests.length).toBeGreaterThanOrEqual(beforeLen)
  })

  it("staggerBackups adelanta los respaldos al instante si la primaria entra en anuncio tras publicar", async () => {
    vi.useFakeTimers()
    const opened: string[] = []
    let ad = false
    const empalme = new Empalme({
      channel: "x",
      openSession: async (_ch, type) => {
        opened.push(type)
        return {
          bandwidth: 1_400_000,
          broadcastId: "1",
          expires: 9_999_999_999,
          fps: 30,
          name: "480p30",
          resolution: "852x480",
          url: `https://v.example/${type}.m3u8`,
          variants,
        }
      },
      fetchPlaylist: async () => (ad ? playlist(105, null, A(3)) : playlist(100, 100, L(100, 103))),
      sources: ["mobile_feed@android", "embed", "site"],
      staggerBackups: true,
    })
    created.push(empalme)
    await empalme.start()
    await vi.advanceTimersByTimeAsync(50)
    expect(opened).toEqual(["mobile_feed@android"])
    // Al siguiente sondeo (2 s, antes del plazo de 4,5 s), la primaria entra en anuncio: respaldos inmediatos.
    ad = true
    await vi.advanceTimersByTimeAsync(2100)
    expect(opened).toEqual(["mobile_feed@android", "embed", "site"])
  })
})

describe("pausas largas al arrancar y fin de anuncio rápido", () => {
  const variant = {
    bandwidth: 1_400_000,
    fps: 30,
    name: "480p30",
    resolution: "852x480",
    url: "https://v.example/480.m3u8",
  }
  const adPlaylist = (
    startIso: string,
    pdtIso: string,
    duration: number,
    roll: string,
    podLength = 1,
    podFilled = duration,
  ): string =>
    [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:0",
      `#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="${startIso}",DURATION=${duration},X-TV-TWITCH-AD-ROLL-TYPE="${roll}",X-TV-TWITCH-AD-POD-LENGTH="${podLength}",X-TV-TWITCH-AD-POD-POSITION="0",X-TV-TWITCH-AD-POD-FILLED-DURATION="${podFilled}"`,
      `#EXT-X-PROGRAM-DATE-TIME:${pdtIso}`,
      "#EXTINF:2.000,Amazon|1",
      "https://x/ad.ts",
    ].join("\n")

  it("en un MIDROLL largo sin VOD rota un respaldo cada 10 s y conserva siempre la sesión con menos espera", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-12-25T10:00:00.000Z"))
    const opens: string[] = []
    const events: EmpalmeEvent[] = []
    let embedOpens = 0
    const empalme = new Empalme({
      channel: "x",
      log: (ev) => events.push(ev),
      openSession: async (_ch, type) => {
        opens.push(type)
        if (type === "embed") embedOpens++
        return {
          ...variant,
          broadcastId: "1",
          expires: 9_999_999_999,
          url: `https://v.example/${type}-${opens.length}.m3u8`,
          variants: [variant],
        }
      },
      fetchPlaylist: async (url) => {
        const nowIso = new Date(Date.now() - 2000).toISOString()
        // La segunda apertura de embed sale limpia y rescata el arranque.
        if (url.includes("embed") && embedOpens >= 2) return playlist(100, 100, L(100, 104))
        // mobile_feed tiene menos anuncio (60 s) que embed y site (180 s): debe conservarse.
        if (url.includes("mobile_feed")) {
          return adPlaylist("2026-12-25T10:00:00.000Z", nowIso, 30, "MIDROLL", 2, 60)
        }
        return adPlaylist("2026-12-25T10:00:00.000Z", nowIso, 30, "MIDROLL", 6, 180)
      },
      sources: ["mobile_feed@android", "embed", "site"],
      vod: false,
    })
    created.push(empalme)
    await empalme.start()
    expect(opens).toEqual(["mobile_feed@android", "embed", "site"])

    // Antes de los 10 s no reabre nada.
    await vi.advanceTimersByTimeAsync(9000)
    expect(opens).toHaveLength(3)
    expect(empalme.status().published).toBe(0)

    // Al pasar los 10 s reabre embed (nunca mobile_feed, que es la que menos espera tiene) y publica directo.
    await vi.advanceTimersByTimeAsync(3000)
    expect(opens).toEqual(["mobile_feed@android", "embed", "site", "embed"])
    expect(events.some((e) => e.ev === "reabrir-pausa-larga" && e["type"] === "embed")).toBe(true)
    expect(empalme.status().published).toBeGreaterThan(0)
  })

  it("no rota sesiones si alguna ya termina en menos de 20 s", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-12-25T10:00:00.000Z"))
    const opens: string[] = []
    const empalme = new Empalme({
      channel: "x",
      openSession: async (_ch, type) => {
        opens.push(type)
        return {
          ...variant,
          broadcastId: "1",
          expires: 9_999_999_999,
          url: `https://v.example/${type}.m3u8`,
          variants: [variant],
        }
      },
      fetchPlaylist: async () =>
        adPlaylist(
          "2026-12-25T10:00:00.000Z",
          new Date(Date.now() - 2000).toISOString(),
          15,
          "PREROLL",
          1,
          15,
        ),
      sources: ["mobile_feed@android", "embed", "site"],
      vod: false,
    })
    created.push(empalme)
    await empalme.start()
    await vi.advanceTimersByTimeAsync(12_000)
    expect(opens).toEqual(["mobile_feed@android", "embed", "site"])
  })

  it("sondea cada 500 ms en los últimos segundos de un anuncio de entrada para publicar antes", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-12-25T10:00:00.000Z"))
    let polls = 0
    const empalme = new Empalme({
      channel: "x",
      openSession: async () => ({
        ...variant,
        broadcastId: "1",
        expires: 9_999_999_999,
        url: "https://v.example/site.m3u8",
        variants: [variant],
      }),
      fetchPlaylist: async () => {
        polls++
        // Quedan 2 s de anuncio al inicio; a los 700 ms ya hay directo.
        if (Date.now() >= Date.parse("2026-12-25T10:00:00.700Z")) {
          return playlist(100, 100, L(100, 104))
        }
        return adPlaylist(
          "2026-12-25T09:59:47.000Z",
          "2026-12-25T09:59:58.000Z",
          15,
          "PREROLL",
          1,
          15,
        )
      },
      sources: ["site"],
      vod: false,
    })
    created.push(empalme)
    await empalme.start()
    expect(polls).toBe(1)
    expect(empalme.status().published).toBe(0)
    // Con el sondeo normal de 2000 ms no publicaría hasta t=2000 ms; con 500 ms publica antes de 1,1 s.
    await vi.advanceTimersByTimeAsync(1100)
    expect(polls).toBeGreaterThanOrEqual(3)
    expect(empalme.status().published).toBeGreaterThan(0)
  })

  it("status().adWait informa los segundos restantes del anuncio más corto y vuelve a null al publicar", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse("2026-12-25T10:00:00.000Z"))
    let releaseLive = false
    const empalme = new Empalme({
      channel: "anuncio",
      openSession: async (_channel, source) => ({
        ...variant,
        broadcastId: "1",
        expires: 9_999_999_999,
        url: `https://media.test/${source}.m3u8`,
        variants: [{ ...variant, url: `https://media.test/${source}.m3u8` }],
      }),
      fetchPlaylist: async (url) => {
        if (releaseLive) return playlist(100, 100, L(100, 104))
        if (url.includes("site")) {
          return adPlaylist(
            "2026-12-25T09:59:45.000Z",
            "2026-12-25T09:59:58.000Z",
            90,
            "MIDROLL",
            3,
            30,
          )
        }
        return adPlaylist(
          "2026-12-25T09:59:50.000Z",
          "2026-12-25T09:59:58.000Z",
          15,
          "PREROLL",
          1,
          15,
        )
      },
      sources: ["site", "embed"],
      vod: false,
    })
    created.push(empalme)
    await empalme.start()
    // Entre ~75 s (site) y ~5 s (embed), informa el mínimo redondeado hacia arriba.
    expect(empalme.status().adWait).toBe(5)
    releaseLive = true
    await vi.advanceTimersByTimeAsync(2100)
    expect(empalme.status().published).toBeGreaterThan(0)
    expect(empalme.status().adWait).toBeNull()
  })
})

describe("arranque rápido desde el VOD", () => {
  const variant = {
    bandwidth: 1_400_000,
    fps: 30,
    name: "480p30",
    resolution: "852x480",
    url: "https://v.example/480.m3u8",
  }
  const vodFetch = () => {
    let mediaFetches = 0
    const heads: string[] = []
    const red: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (init?.method === "HEAD") {
        heads.push(url.href)
        return new Response(null)
      }
      if (url.hostname === "gql.twitch.tv") {
        const { query } = JSON.parse(String(init?.body))
        if (query.includes("videoPlaybackAccessToken")) {
          return Response.json({
            data: { videoPlaybackAccessToken: { signature: "s", value: "{}" } },
          })
        }
        return Response.json({
          data: {
            user: {
              stream: {
                id: "b1",
                archiveVideo: { id: "999", recordedAt: "2026-12-25T10:00:00.000Z" },
              },
            },
          },
        })
      }
      if (url.hostname === "usher.ttvnw.net") {
        return new Response(
          "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=852x480\nhttps://vod.example/480/index-dvr.m3u8",
        )
      }
      mediaFetches++
      return new Response(
        [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:10",
          "#EXT-X-PROGRAM-DATE-TIME:2026-12-25T10:00:00.000Z",
          "#EXTINF:10.000,",
          "0.ts",
          "#EXT-X-PROGRAM-DATE-TIME:2026-12-25T10:00:10.000Z",
          "#EXTINF:10.000,",
          "1.ts",
        ].join("\n"),
      )
    }
    return { heads, mediaFetches: () => mediaFetches, red }
  }

  it("encadena la lista del VOD en paralelo a los respaldos, calienta su host y no la pide dos veces", async () => {
    let releaseBackup: () => void = () => undefined
    const mock = vodFetch()
    const empalme = new Empalme({
      channel: "x",
      deferVod: true,
      fetch: mock.red,
      fetchPlaylist: async () => playlist(0, null, A(4)),
      openSession: async (_ch, type) => {
        if (type !== "mobile_feed@android") {
          await new Promise<void>((done) => {
            releaseBackup = done
          })
        }
        return { ...variant, broadcastId: "b1", expires: 9_999_999_999, variants: [variant] }
      },
      sources: ["mobile_feed@android", "embed"],
      staggerBackups: true,
      vod: true,
    })
    created.push(empalme)
    await empalme.start()
    // Mientras el respaldo aún está abriendo, el VOD ya se ha abierto, ha leído su lista y ha calentado su host.
    await vi.waitFor(() => expect(mock.mediaFetches()).toBe(1))
    expect(mock.heads).toEqual(["https://vod.example/480/0.ts"])
    expect(empalme.status().published).toBe(0)

    // Al terminar el respaldo también en anuncio, arranca del VOD reutilizando la lista recién leída (sin segunda petición).
    releaseBackup()
    await empalme.waitFor(1, 1000)
    expect(mock.mediaFetches()).toBe(1)
    expect(shape(empalme.publishedForTests)).toBe("V V")
  })

  it("al pasar el ratón adelanta el VOD solo si la primaria trae anuncio, sin publicar ni descargar vídeo", async () => {
    const cleanMock = vodFetch()
    const clean = new Empalme({
      channel: "limpio",
      deferVod: true,
      fetch: cleanMock.red,
      fetchPlaylist: async () => playlist(100, 100, L(100, 104)),
      openSession: async () => ({
        ...variant,
        broadcastId: "b1",
        expires: 9_999_999_999,
        variants: [variant],
      }),
      sources: ["mobile_feed@android", "embed"],
      staggerBackups: true,
      vod: true,
    })
    created.push(clean)
    await clean.start(true)
    await tick()
    expect(cleanMock.mediaFetches()).toBe(0)

    const adMock = vodFetch()
    const conAnuncio = new Empalme({
      channel: "anuncio",
      deferVod: true,
      fetch: adMock.red,
      fetchPlaylist: async () => playlist(0, null, A(4)),
      openSession: async () => ({
        ...variant,
        broadcastId: "b1",
        expires: 9_999_999_999,
        variants: [variant],
      }),
      sources: ["mobile_feed@android", "embed"],
      staggerBackups: true,
      vod: true,
    })
    created.push(conAnuncio)
    await conAnuncio.start(true)
    await vi.waitFor(() => expect(adMock.mediaFetches()).toBe(1))
    expect(adMock.heads).toEqual(["https://vod.example/480/0.ts"])
    expect(conAnuncio.status().published).toBe(0)
    // Al pulsar (newVisit), entra en el VOD con la lista ya preparada.
    conAnuncio.newVisit()
    await conAnuncio.waitFor(1, 1000)
    expect(adMock.mediaFetches()).toBe(1)
    expect(shape(conAnuncio.publishedForTests)).toBe("V V")
  })
})
