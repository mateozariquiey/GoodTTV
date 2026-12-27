import { afterEach, describe, expect, it, vi } from "vitest"
import {
  HttpError,
  NotLiveError,
  openVariant,
  playlistDelayIncrease,
  prefetchTokens,
  preparedVariant,
  prepareStreams,
  sessionKind,
  Vod,
  vodHour,
  vodMasterOf,
  vodToken,
} from "./twitch-source"

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("openVariant, cuando no se puede abrir", () => {
  const conToken = (usher: number) =>
    vi.fn(async (input: RequestInfo | URL) =>
      new URL(input instanceof Request ? input.url : String(input)).hostname === "gql.twitch.tv"
        ? Response.json({
            data: { streamPlaybackAccessToken: { signature: "s", value: "{}" } },
          })
        : new Response("", { status: usher }),
    ) as unknown as typeof fetch
  const conGql = (cuerpo: unknown) =>
    vi.fn(async () => Response.json(cuerpo)) as unknown as typeof fetch

  it("usher rechaza el canal (sin emisión, solo para suscriptores): no se puede ver", async () => {
    await expect(openVariant("c", "site", "d", null, conToken(404))).rejects.toBeInstanceOf(
      NotLiveError,
    )
    await expect(openVariant("c", "site", "d", null, conToken(403))).rejects.toBeInstanceOf(
      NotLiveError,
    )
  })

  it("el canal no existe: no se puede ver", async () => {
    const red = conGql({ data: { streamPlaybackAccessToken: null } })
    await expect(openVariant("c", "site", "d", null, red)).rejects.toBeInstanceOf(NotLiveError)
  })

  it("Twitch falla o limita, o gql no da datos: es un fallo, no dice nada del canal", async () => {
    await expect(openVariant("c", "site", "d", null, conToken(500))).rejects.toBeInstanceOf(
      HttpError,
    )
    await expect(openVariant("c", "site", "d", null, conToken(429))).rejects.toBeInstanceOf(
      HttpError,
    )
    const red = conGql({ data: null, errors: [{ message: "service error" }] })
    await expect(openVariant("c", "site", "d", null, red)).rejects.not.toBeInstanceOf(NotLiveError)
    const sinToken = conGql({
      data: { streamPlaybackAccessToken: null },
      errors: [{ message: "service error" }],
    })
    await expect(openVariant("c", "site", "d", null, sinToken)).rejects.not.toBeInstanceOf(
      NotLiveError,
    )
  })
})

describe("sessionKind", () => {
  it("separa el tipo de reproductor y la plataforma; sin plataforma, la web", () => {
    expect(sessionKind("site")).toEqual({ platform: "web", playerType: "site" })
    expect(sessionKind("mobile_feed@android")).toEqual({
      platform: "android",
      playerType: "mobile_feed",
    })
  })
})

// Una red falsa que contesta a gql con un token, a usher con una lista maestra y a su variante con la lista del VOD
// (`vod`); anota a dónde se pidió.
const fakeRed = (vod = "#EXTM3U\n") => {
  const hosts: string[] = []
  const red = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    hosts.push(url.hostname)
    if (url.hostname === "gql.twitch.tv") {
      const token = { signature: "s", value: JSON.stringify({ expires: 1 }) }
      return Response.json({
        data: {
          streamPlaybackAccessToken: token,
          user: { stream: { archiveVideo: { id: "9", recordedAt: "2026-10-16T10:00:00Z" } } },
          videoPlaybackAccessToken: token,
        },
      })
    }
    if (url.hostname === "v.example") return new Response(vod)
    return new Response(
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,FRAME-RATE=60.000\nhttps://v.example/a.m3u8\n",
    )
  })
  return { hosts, red }
}

describe("red inyectada", () => {
  it("openVariant y el VOD piden token y listas por el fetch que se les da, no por el global", async () => {
    const global = vi.fn(async () => new Response(null, { status: 599 }))
    vi.stubGlobal("fetch", global)
    const { hosts, red } = fakeRed()
    const opened = await openVariant("canal", "site", "d", null, red)
    expect(opened.url).toBe("https://v.example/a.m3u8")
    await new Vod("canal", null, red).open()
    expect(hosts).toEqual([
      "gql.twitch.tv",
      "usher.ttvnw.net",
      "gql.twitch.tv",
      "gql.twitch.tv",
      "usher.ttvnw.net",
    ])
    expect(global).not.toHaveBeenCalled()
  })
})

describe("el token y la lista maestra de un VOD", () => {
  it("pide el token de invitado del vídeo y arma la lista de usher con él, como el reproductor web", async () => {
    const red = vi.fn(async () =>
      Response.json({ data: { videoPlaybackAccessToken: { signature: "firma", value: "{}" } } }),
    ) as unknown as typeof fetch
    const token = await vodToken("2904365699", "d", red)
    expect(token).toEqual({ signature: "firma", value: "{}" })
    if (token === null) throw new Error("sin token")
    const url = new URL(vodMasterOf("2904365699", token))
    expect(url.origin + url.pathname).toBe("https://usher.ttvnw.net/vod/2904365699.m3u8")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      allow_source: "true",
      p: expect.stringMatching(/^\d+$/),
      platform: "web",
      player_backend: "mediaplayer",
      playlist_include_framerate: "true",
      sig: "firma",
      supported_codecs: "h264",
      token: "{}",
    })
  })

  it("sin token en la respuesta, null", async () => {
    const red = vi.fn(async () => Response.json({ data: { videoPlaybackAccessToken: null } }))
    expect(await vodToken("1", "d", red as unknown as typeof fetch)).toBeNull()
  })
})

describe("Vod", () => {
  it("si el VOD no tiene la calidad del directo, usa la más parecida (REP-4)", async () => {
    const pedidas: string[] = []
    const red = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      pedidas.push(url.pathname)
      if (url.hostname === "gql.twitch.tv") {
        const token = { signature: "s", value: JSON.stringify({ expires: 1 }) }
        return Response.json({
          data: {
            user: { stream: { archiveVideo: { id: "9", recordedAt: "2026-10-16T10:00:00Z" } } },
            videoPlaybackAccessToken: token,
          },
        })
      }
      if (url.hostname === "v.example") return new Response("#EXTM3U\n")
      return new Response(
        [
          "#EXTM3U",
          "#EXT-X-STREAM-INF:BANDWIDTH=3000,RESOLUTION=1280x720,FRAME-RATE=60.000",
          "https://v.example/720p60.m3u8",
          "#EXT-X-STREAM-INF:BANDWIDTH=1500,RESOLUTION=852x480,FRAME-RATE=30.000",
          "https://v.example/480p.m3u8",
        ].join("\n"),
      )
    })
    const vod = new Vod("canal", { fps: 60, resolution: "1920x1080" }, red)
    await vod.open()
    await vod.refresh()
    expect(pedidas.at(-1)).toBe("/720p60.m3u8")
  })

  const vodCon = async (lista: string[]) => {
    const vod = new Vod("canal", null, fakeRed(["#EXTM3U", ...lista].join("\n")).red)
    await vod.open()
    await vod.refresh()
    return vod
  }

  it("reutiliza una lista idéntica y recoge correcciones y nuevos trozos en el siguiente sondeo", async () => {
    const { red } = fakeRed()
    const vod = new Vod("canal", null, red)
    await vod.open()
    const original = "#EXTM3U\n#EXTINF:10,\n0.ts\n#EXTINF:10,\n1.ts\n"
    const changed = original.replace("0.ts", "2.ts")
    const next = `${changed}#EXTINF:9,\n3.ts\n`
    for (const text of [original, original, changed, next])
      red.mockResolvedValueOnce(new Response(text))
    await vod.refresh()
    const first = vod.segments
    await vod.refresh()
    expect(vod.segments).toBe(first)
    await vod.refresh()
    expect(vod.segments[0]?.url).toBe("https://v.example/2.ts")
    await vod.refresh()
    expect(vod.segments.at(-1)).toMatchObject({
      duration: 9,
      elapsed: 20,
      url: "https://v.example/3.ts",
    })
  })

  it("con ETag pregunta solo si ha cambiado, y al abrir otra vez la vuelve a pedir entera", async () => {
    const { red } = fakeRed()
    const vod = new Vod("canal", null, red)
    await vod.open()
    const pedida = () => new Headers(red.mock.lastCall?.[1]?.headers).get("If-None-Match")
    const lista = (trozo: string, etag: string) =>
      new Response(`#EXTM3U\n#EXTINF:10,\n${trozo}\n`, { headers: { ETag: etag } })
    red.mockResolvedValueOnce(lista("0.ts", '"uno"'))
    await vod.refresh()
    expect(pedida()).toBeNull()
    const first = vod.segments
    red.mockResolvedValueOnce(new Response(null, { status: 304 }))
    await vod.refresh()
    expect(pedida()).toBe('"uno"')
    expect(vod.segments).toBe(first)
    red.mockResolvedValueOnce(lista("1.ts", '"dos"'))
    await vod.refresh()
    expect(vod.segments[0]?.url).toBe("https://v.example/1.ts")
    // Un fallo entre medias no pierde la lista ni la etiqueta.
    red.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(vod.refresh()).rejects.toThrow()
    expect(vod.segments).toHaveLength(1)
    red.mockResolvedValueOnce(new Response(null, { status: 304 }))
    await vod.refresh()
    expect(pedida()).toBe('"dos"')
    await vod.open()
    await vod.refresh()
    expect(pedida()).toBeNull()
  })

  it("lee la hora de cada trozo y, al que no la trae, le da la del anterior más su duración", async () => {
    const vod = await vodCon([
      "#EXT-X-PROGRAM-DATE-TIME:2026-10-16T10:00:02.500Z",
      "#EXTINF:10.000,",
      "0.ts",
      "#EXTINF:10.000,",
      "1.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:10.000,",
      "2.ts",
    ])
    const [primero, segundo, tercero] = vod.segments
    if (primero === undefined || segundo === undefined || tercero === undefined)
      throw new Error("sin trozos")
    expect(vodHour(vod, primero)).toBe(Date.parse("2026-10-16T10:00:02.500Z"))
    expect(vodHour(vod, segundo)).toBe(Date.parse("2026-10-16T10:00:12.500Z"))
    // Tras una discontinuidad no se sigue contando: cuándo empezó a grabarse (10:00:00) más su posición.
    expect(tercero.pdt).toBeNull()
    expect(vodHour(vod, tercero)).toBe(Date.parse("2026-10-16T10:00:20Z"))
  })

  it("sin hora en la lista, o con una que no se entiende, cuándo empezó a grabarse más su posición", async () => {
    const vod = await vodCon([
      "#EXTINF:10.000,",
      "0.ts",
      "#EXT-X-PROGRAM-DATE-TIME:no-es-una-fecha",
      "#EXTINF:10.000,",
      "1.ts",
    ])
    expect(vod.segments.map((s) => vodHour(vod, s))).toEqual([
      Date.parse("2026-10-16T10:00:00Z"),
      Date.parse("2026-10-16T10:00:10Z"),
    ])
  })
})

const principal = "mobile_feed@android"
const maestra = () =>
  new Response(
    "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=852x480,FRAME-RATE=30.000\nhttps://v.example/480p.m3u8\n",
  )

const respuestaToken = (login: string, segundos = 1200) => ({
  data: {
    streamPlaybackAccessToken: {
      signature: "s",
      value: JSON.stringify({ channel: login, expires: Math.floor(Date.now() / 1000) + segundos }),
    },
  },
})

const redDeTokens = ({
  lote = (canales) => Response.json(canales.map((login) => respuestaToken(login))),
  individual = (login) => Response.json(respuestaToken(login)),
  usher = maestra,
}: {
  lote?: (canales: string[]) => Response | Promise<Response>
  individual?: (login: string) => Response | Promise<Response>
  usher?: (url: URL) => Response | Promise<Response>
} = {}) => {
  const consultas: string[][] = []
  let maestras = 0
  const red: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== "gql.twitch.tv") {
      maestras++
      return usher(url)
    }
    const body = JSON.parse(String(init?.body))
    if (Array.isArray(body)) {
      const canales = body.map((item) => item.variables.login)
      consultas.push(canales)
      return lote(canales)
    }
    consultas.push([body.variables.login])
    return individual(body.variables.login)
  }
  const abrir = (login: string, source = principal) => openVariant(login, source, "dev", null, red)
  return { abrir, consultas, red, totalMaestras: () => maestras }
}

it.each(["123", "456", null])(
  "usa el id de la grabación solo en la emisión confirmada por la maestra (%s)",
  async (broadcast) => {
    const queries: string[] = []
    const red: typeof fetch = async (input, init) => {
      if (new URL(String(input)).hostname !== "gql.twitch.tv") return maestra()
      const { query } = JSON.parse(String(init?.body))
      if (query.includes("videoPlaybackAccessToken")) {
        queries.push("token-VOD")
        return Response.json({
          data: { videoPlaybackAccessToken: { signature: "s", value: "{}" } },
        })
      }
      const live = query.includes("streamPlaybackAccessToken")
      queries.push(live ? "directo" : "emisión")
      const stream = {
        id: "123",
        archiveVideo: { id: live ? "91" : "92", recordedAt: "2026-10-16T10:00:00Z" },
      }
      return Response.json({
        data: {
          ...respuestaToken("uno").data,
          user: query.includes("archiveVideo") ? { stream } : null,
        },
      })
    }
    await openVariant("uno", principal, "dev", null, red, true)
    const vod = new Vod("uno", null, red)
    await vod.open(broadcast)
    expect(vod.id).toBe(broadcast === "123" ? "91" : "92")
    expect(queries).toEqual(
      broadcast === "123" ? ["directo", "token-VOD"] : ["directo", "emisión", "token-VOD"],
    )
  },
)

it("la grabación es opcional, y en solo directo ni se consulta", async () => {
  const archive: boolean[] = []
  const red: typeof fetch = async (_, init) => {
    if (!init?.body) return maestra()
    const { query, variables } = JSON.parse(String(init.body))
    const withVod = query.includes("archiveVideo")
    archive.push(withVod)
    return Response.json(
      withVod ? { errors: [{ message: "campo desconocido" }] } : respuestaToken(variables.login),
    )
  }
  await openVariant("uno", principal, "dev", null, red, true)
  await openVariant("dos", principal, "dev", null, red)
  expect(archive).toEqual([true, false, false])
})

describe("preparar directos visibles", () => {
  it("consulta solo las listas, comparte el adelanto entre calidades aunque el ratón pase dos veces", async () => {
    const rutas: string[] = []
    const { red, consultas } = redDeTokens({
      usher: (url) => {
        rutas.push(url.pathname)
        if (url.hostname === "v.example") return new Response("#EXTM3U\n#EXTINF:2,anuncio\nad.ts")
        return new Response(
          `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080
https://v.example/alta.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360
https://v.example/baja.m3u8`,
        )
      },
    })
    await prepareStreams(["uno", "uno"], red)
    await prepareStreams(["uno"], red)
    expect(consultas).toEqual([["uno"]])
    expect(rutas).toEqual(["/api/channel/hls/uno.m3u8", "/alta.m3u8"])
    const baja = preparedVariant("uno", { resolution: "640x360", fps: 30 }, red)
    expect(baja?.url).toBe("https://v.example/baja.m3u8")
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/alta.m3u8")
    expect(rutas).toHaveLength(2)
  })

  it("descarta la maestra si falla la primera lista o si la preparación caducó", async () => {
    vi.useFakeTimers()
    const { red, abrir, totalMaestras, consultas } = redDeTokens({
      usher: (url) =>
        url.hostname === "v.example" && url.pathname === "/480p.m3u8"
          ? new Response("", { status: 503 })
          : maestra(),
    })
    await prepareStreams(["uno"], red)
    await abrir("uno")
    expect(totalMaestras()).toBe(3)
    const otra = redDeTokens()
    await prepareStreams(["dos"], otra.red)
    expect(preparedVariant("dos", null, otra.red)).toBeDefined()
    vi.advanceTimersByTime(300_000)
    expect(preparedVariant("dos", null, otra.red)).toBeUndefined()
    await otra.abrir("dos")
    expect(otra.totalMaestras()).toBe(3)
    expect(consultas).toEqual([["uno"]])
  })

  it("la maestra ya vale durante la primera lista y la respuesta tardía no pisa otra apertura", async () => {
    let finish: (response: Response) => void = () => {}
    const pending = new Promise<Response>((resolve) => (finish = resolve))
    let first = true
    const { red, abrir, totalMaestras } = redDeTokens({
      usher: (url) => {
        if (url.hostname === "v.example") return pending
        if (!first) return maestra()
        first = false
        return new Response(
          "#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nhttps://v.example/720p.m3u8",
        )
      },
    })
    const preload = prepareStreams(["uno"], red)
    await vi.waitFor(() => expect(totalMaestras()).toBe(2))
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/720p.m3u8")
    await abrir("uno")
    finish(new Response("#EXTM3U"))
    await preload
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/480p.m3u8")
    expect(totalMaestras()).toBe(3)
  })

  it.each([false, true])(
    "el clic reclama la maestra en curso con plazo desde que salió (tarde: %s)",
    async (late) => {
      vi.useFakeTimers()
      let finish: (response: Response) => void = () => {}
      let first = true
      const { red, abrir, totalMaestras } = redDeTokens({
        usher: () => {
          if (!first) return maestra()
          first = false
          return new Promise((resolve) => (finish = resolve))
        },
      })
      const preload = prepareStreams(["uno"], red)
      await vi.advanceTimersByTimeAsync(200)
      const click = abrir("uno")
      await vi.advanceTimersByTimeAsync(49)
      expect(totalMaestras()).toBe(1)
      if (late) await vi.advanceTimersByTimeAsync(1)
      finish(
        new Response("#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1280x720\nhttps://v.example/720p.m3u8"),
      )
      const source = await click
      await preload
      expect(totalMaestras()).toBe(late ? 2 : 1)
      expect(source.resolution).toBe(late ? "852x480" : "1280x720")
      expect(preparedVariant("uno", null, red)?.url).toBe(source.url)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it.each([0, 503, 429])(
    "si falla la maestra que el clic estaba esperando, recupera solo el fallo pasajero (%i)",
    async (status) => {
      vi.useFakeTimers()
      let intentos = 0
      const { red, abrir, consultas } = redDeTokens({
        usher: async () => {
          if (++intentos > 1) return maestra()
          await new Promise((resolve) => setTimeout(resolve, 120))
          if (!status) throw new TypeError("sin conexión")
          return new Response("", { status })
        },
      })
      const preload = prepareStreams(["uno"], red)
      await vi.advanceTimersByTimeAsync(100)
      const click = abrir("uno")
      const resultado =
        status === 429
          ? expect(click).rejects.toMatchObject({ status })
          : expect(click).resolves.toMatchObject({ resolution: "852x480" })
      await Promise.all([preload, resultado, vi.advanceTimersByTimeAsync(20)])
      expect(intentos).toBe(status === 429 ? 1 : 2)
      expect(consultas).toEqual([["uno"]])
    },
  )

  it("solo guarda la principal, con su red y como máximo cinco minutos aunque se consulte", async () => {
    vi.useFakeTimers()
    const { red, abrir } = redDeTokens()
    await abrir("uno", "site")
    expect(preparedVariant("uno", null, red)).toBeUndefined()
    await abrir("uno")
    expect(preparedVariant("uno", null, redDeTokens().red)).toBeUndefined()
    vi.advanceTimersByTime(299_999)
    expect(preparedVariant("uno", null, red)).toBeDefined()
    vi.advanceTimersByTime(1)
    expect(preparedVariant("uno", null, red)).toBeUndefined()
  })

  it("renueva una sesión preparada a los cuatro minutos con una sola lista de medios si da directo", async () => {
    vi.useFakeTimers()
    const rutas: string[] = []
    const { red, consultas } = redDeTokens({
      usher: (url) => {
        rutas.push(url.pathname)
        if (url.hostname === "v.example") {
          return new Response(
            `#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${new Date().toISOString()}\n#EXTINF:2,live\nseg.ts`,
          )
        }
        return maestra()
      },
    })
    await prepareStreams(["uno"], red)
    expect(consultas).toEqual([["uno"]])
    expect(rutas).toEqual(["/api/channel/hls/uno.m3u8", "/480p.m3u8"])

    // A los 3 min todavía queda más de 90 s: no vuelve a consultar nada.
    vi.advanceTimersByTime(180_000)
    await prepareStreams(["uno"], red)
    expect(rutas).toHaveLength(2)

    // A los 4 min (quedan 60 s <= 90 s): consulta solo la lista de medios, sin nuevo token ni maestra.
    vi.advanceTimersByTime(60_000)
    await prepareStreams(["uno"], red)
    expect(consultas).toEqual([["uno"]])
    expect(rutas).toEqual(["/api/channel/hls/uno.m3u8", "/480p.m3u8", "/480p.m3u8"])

    // La sesión sigue viva 4 min después de renovarla (minuto 8 en total).
    vi.advanceTimersByTime(240_000)
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/480p.m3u8")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("marca la sesión como no lista si la renovación encuentra un midroll o el final de la emisión", async () => {
    vi.useFakeTimers()
    let respuesta = "#EXTM3U\n#EXTINF:2,live\nseg.ts"
    const { red } = redDeTokens({
      usher: (url) => (url.hostname === "v.example" ? new Response(respuesta) : maestra()),
    })
    await prepareStreams(["uno", "dos"], red)
    vi.advanceTimersByTime(240_000)

    respuesta = "#EXTM3U\n#EXTINF:2,Amazon|midroll\nad.ts"
    await prepareStreams(["uno"], red)
    expect(preparedVariant("uno", null, red)).toBeUndefined()

    respuesta = "#EXTM3U\n#EXTINF:2,live\nseg.ts\n#EXT-X-ENDLIST"
    await prepareStreams(["dos"], red)
    expect(preparedVariant("dos", null, red)).toBeUndefined()
  })

  it("rota la sesión antes de caducar el token sin soltar la vieja mientras la nueva pasa su anuncio", async () => {
    vi.useFakeTimers()
    let generacion = 0
    let listaNueva = "#EXTM3U\n#EXTINF:2,Amazon|preroll\nad.ts"
    const { red, consultas } = redDeTokens({
      usher: (url) => {
        if (url.hostname === "v.example") {
          return new Response(
            url.pathname === "/v1.m3u8" ? "#EXTM3U\n#EXTINF:2,live\nseg.ts" : listaNueva,
          )
        }
        generacion++
        return new Response(
          `#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=852x480\nhttps://v.example/v${generacion}.m3u8`,
        )
      },
    })
    await prepareStreams(["uno"], red)
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/v1.m3u8")

    // Mantener viva a los 4, 8 y 12 min; el token caduca en caché a los 15 min.
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(240_000)
      await prepareStreams(["uno"], red)
    }
    expect(consultas).toHaveLength(1)
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/v1.m3u8")

    // A los 13,5 min (quedan 90 s para caducar el token): abre v2 en segundo plano.
    vi.advanceTimersByTime(90_000)
    await prepareStreams(["uno"], red)
    expect(consultas).toHaveLength(2)
    // Como v2 entró con anuncio, durante 25 s sigue sirviendo v1 (limpia).
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/v1.m3u8")

    // Pasados 25 s, v2 ya ha cumplido su anuncio y toma el relevo sin hueco.
    vi.advanceTimersByTime(25_000)
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/v2.m3u8")

    // Si la rotación entra ya limpia (sin anuncio), sustituye al momento.
    listaNueva = "#EXTM3U\n#EXTINF:2,live\nseg.ts"
    vi.advanceTimersByTime(13.5 * 60_000)
    await prepareStreams(["uno"], red)
    expect(preparedVariant("uno", null, red)?.url).toBe("https://v.example/v3.m3u8")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("los respaldos de muchos canales no expulsan de caché las sesiones principales preparadas", async () => {
    const { red, abrir } = redDeTokens({
      usher: (url) =>
        url.hostname === "v.example" ? new Response("#EXTM3U\n#EXTINF:2,live\nseg.ts") : maestra(),
    })
    const preparados = ["p1", "p2", "p3", "p4", "p5", "p6"]
    await prepareStreams(preparados, red)
    // Abrir 16 canales con sus tres respaldos (48 entradas de respaldo + 16 principales = 64).
    for (let i = 0; i < 16; i++) {
      const canal = `otro${i}`
      await abrir(canal)
      await abrir(canal, "embed")
      await abrir(canal, "site")
      await abrir(canal, "popout")
    }
    for (const canal of preparados) {
      expect(preparedVariant(canal, null, red)).toBeDefined()
    }
  })

  it("no guarda la hora de un anuncio de entrada como retraso base del directo", async () => {
    vi.useFakeTimers()
    const { red } = redDeTokens({
      usher: (url) => {
        if (url.hostname === "v.example") {
          return new Response(
            `#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${new Date().toISOString()}\n#EXTINF:2,Amazon|preroll\nad.ts`,
          )
        }
        return maestra()
      },
    })
    await prepareStreams(["retrasado"], red)
    const variant = preparedVariant("retrasado", null, red)
    if (variant === undefined) throw new Error("sin variante")
    // Al terminar el anuncio, el directo llega con 35 s de retraso propio del emisor:
    // no debe parecer un aumento de retraso de 35 s sobre el anuncio.
    vi.advanceTimersByTime(20_000)
    const pdtDirecto = new Date(Date.now() - 35_000).toISOString()
    expect(
      playlistDelayIncrease(
        variant,
        `#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${pdtDirecto}\n#EXTINF:2,live\nseg.ts`,
      ),
    ).toBe(0)
  })
})

describe("caché y precarga por lotes de tokens", () => {
  it("precarga hasta seis canales distintos en un POST y reutiliza el token al abrir", async () => {
    const { abrir, consultas, red } = redDeTokens()
    await prefetchTokens(["uno", "dos", "UNO", "a", "b", "c", "d", "e"], red)
    expect((await abrir("uno")).url).toBe("https://v.example/480p.m3u8")
    expect(consultas).toEqual([["uno", "dos", "a", "b", "c", "d"]])
  })

  it("las cuatro celdas que abren durante la precarga comparten el POST de la cuadrícula", async () => {
    const { abrir, consultas, red, totalMaestras } = redDeTokens({
      usher: (url) => {
        // Verifica el canal de cada respuesta sin guardar la URL.
        const { channel } = JSON.parse(url.searchParams.get("token") ?? "{}")
        return url.pathname.endsWith(`/${channel}.m3u8`)
          ? maestra()
          : new Response("", { status: 400 })
      },
    })
    const canales = ["uno", "dos", "tres", "cuatro"]
    await Promise.all([prefetchTokens(canales, red), ...canales.map((login) => abrir(login))])
    expect(totalMaestras()).toBe(4)
    expect(consultas).toEqual([canales])
  })

  it("Inicio solo pide los canales nuevos y un clic durante el lote aprovecha esa consulta", async () => {
    const { abrir, consultas, red } = redDeTokens()
    await Promise.all([
      prefetchTokens(["uno", "dos"], red),
      prefetchTokens(["DOS", "uno"], red),
      prefetchTokens(["dos", "tres"], red),
      abrir("dos"),
    ])
    expect(consultas).toEqual([["uno", "dos"], ["tres"]])
  })

  it("dos aperturas en frío piden el token al instante y la precarga posterior no lo repite", async () => {
    const { abrir, consultas, red, totalMaestras } = redDeTokens()
    const primera = abrir("uno")
    expect(consultas).toEqual([["uno"]])
    await Promise.all([primera, abrir("uno"), prefetchTokens(["uno"], red)])
    expect(totalMaestras()).toBe(2)
    expect(consultas).toEqual([["uno"]])
  })

  it("separa la red, el tipo de reproductor y la plataforma, también durante el lote", async () => {
    const { abrir, consultas, red } = redDeTokens()
    const otra = redDeTokens()
    await Promise.all([
      prefetchTokens(["uno"], red),
      abrir("uno", "site"),
      abrir("uno", "embed"),
      abrir("uno", "mobile_feed@web"),
      otra.abrir("uno"),
      abrir("UNO"),
    ])
    expect(consultas).toHaveLength(4)
    expect(otra.consultas).toHaveLength(1)
  })

  it("si el lote tarda, abre por su cuenta y la respuesta tardía solo sirve para los demás", async () => {
    vi.useFakeTimers()
    let terminar: (respuesta: Response) => void = () => {}
    const { abrir, consultas, red } = redDeTokens({
      lote: () => new Promise((resolve) => (terminar = resolve)),
    })
    const precarga = prefetchTokens(["uno", "dos"], red)
    vi.advanceTimersByTime(200)
    const apertura = abrir("uno")
    expect(consultas).toHaveLength(1)
    // Solo queda lo que falta hasta los 250 ms del lote, aunque el clic sea posterior.
    await vi.advanceTimersByTimeAsync(50)
    expect(consultas).toEqual([["uno", "dos"], ["uno"]])
    const reciente = await apertura
    terminar(Response.json([respuestaToken("uno", 500), respuestaToken("dos")]))
    await precarga
    expect((await abrir("uno")).expires).toBe(reciente.expires)
    await abrir("dos")
    expect(consultas).toHaveLength(2)
  })

  it("si la precarga falla, el clic no espera al temporizador y se puede volver a precargar", async () => {
    vi.useFakeTimers()
    const { abrir, consultas, red } = redDeTokens({ lote: () => new Response("", { status: 503 }) })
    await Promise.all([prefetchTokens(["uno", "dos"], red), abrir("uno")])
    await prefetchTokens(["dos"], red)
    expect(consultas).toEqual([["uno", "dos"], ["uno"], ["dos"]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("un lote parcial solo aprovecha tokens legibles y con más de un minuto de vigencia", async () => {
    const { abrir, consultas, red } = redDeTokens({
      lote: () =>
        Response.json([
          respuestaToken("a"),
          respuestaToken("b", 60),
          { data: { streamPlaybackAccessToken: { signature: "s", value: "ilegible" } } },
          { errors: [{}] },
        ]),
    })
    const canales = ["a", "b", "c", "d", "e"]
    await Promise.all([prefetchTokens(canales, red), ...canales.map((login) => abrir(login))])
    expect(consultas).toEqual([canales, ["b"], ["c"], ["d"], ["e"]])
  })

  it("no presenta a usher el token que ha caducado en caché", async () => {
    vi.useFakeTimers()
    const { abrir, consultas, red } = redDeTokens({
      lote: () => Response.json([respuestaToken("uno", 62)]),
    })
    await prefetchTokens(["uno"], red)
    await abrir("uno")
    expect(consultas).toHaveLength(1)
    vi.advanceTimersByTime(2000)
    await abrir("uno")
    expect(consultas).toHaveLength(2)
  })

  it("el fallo de una petición compartida permite un nuevo intento", async () => {
    let intentos = 0
    const { abrir, consultas } = redDeTokens({
      individual: (login) =>
        ++intentos === 1 ? new Response("", { status: 503 }) : Response.json(respuestaToken(login)),
    })
    const resultados = await Promise.allSettled([abrir("uno"), abrir("uno")])
    expect(resultados.map((r) => r.status)).toEqual(["rejected", "rejected"])
    await abrir("uno")
    expect(consultas).toHaveLength(2)
  })

  it.each([400, 401, 403])(
    "dos rechazos %i simultáneos comparten la renovación",
    async (status) => {
      let intentos = 0
      const { abrir, consultas, red } = redDeTokens({
        usher: () => (++intentos <= 2 ? new Response("", { status }) : maestra()),
      })
      await prefetchTokens(["canal"], red)
      await Promise.all([abrir("canal"), abrir("canal")])
      expect(consultas).toHaveLength(2)
      expect(intentos).toBe(4)
    },
  )

  it("un rechazo tardío aprovecha la renovación de otra apertura sin invalidarla", async () => {
    let rechazar: () => void = () => {}
    let intentos = 0
    const { abrir, consultas, red } = redDeTokens({
      usher: () => {
        intentos++
        if (intentos === 1)
          return new Promise((resolve) => {
            rechazar = () => resolve(new Response("", { status: 403 }))
          })
        return intentos === 2 ? new Response("", { status: 403 }) : maestra()
      },
    })
    await prefetchTokens(["uno"], red)
    const lenta = abrir("uno")
    await abrir("uno")
    rechazar()
    await lenta
    await abrir("uno")
    expect(consultas).toHaveLength(2)
    expect(intentos).toBe(5)
  })

  it("si usher rechaza también el nuevo, no lo conserva ni vuelve a intentarlo", async () => {
    const { abrir, consultas, red, totalMaestras } = redDeTokens({
      usher: () => new Response("", { status: 403 }),
    })
    await prefetchTokens(["uno"], red)
    await expect(abrir("uno")).rejects.toBeInstanceOf(NotLiveError)
    expect(totalMaestras()).toBe(2)
    await expect(abrir("uno")).rejects.toBeInstanceOf(NotLiveError)
    expect(consultas).toHaveLength(3)
    expect(totalMaestras()).toBe(3)
  })

  it.each([404, 408, 429, 500])("un %i de usher no provoca una renovación", async (status) => {
    const { abrir, consultas, red, totalMaestras } = redDeTokens({
      usher: () => new Response("", { status }),
    })
    await prefetchTokens(["uno"], red)
    await expect(abrir("uno")).rejects.toBeInstanceOf(status === 404 ? NotLiveError : HttpError)
    expect(consultas).toHaveLength(1)
    expect(totalMaestras()).toBe(1)
  })

  it("los errores de lectura de gql y de transporte de usher no revelan respuestas ni direcciones", async () => {
    const gql = redDeTokens({ individual: () => new Response("contenido privado") })
    await expect(gql.abrir("uno")).rejects.toThrow(/^respuesta de gql ilegible$/)
    const red = redDeTokens({
      usher: (url) => {
        throw new Error(String(url))
      },
    })
    await expect(red.abrir("uno")).rejects.toThrow(/^fallo de red en usher$/)
  })
})
