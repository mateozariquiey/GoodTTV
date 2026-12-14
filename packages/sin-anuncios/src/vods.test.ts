import { describe, expect, it, vi } from "vitest"
import {
  commentsFrom,
  liveArchive,
  storyboardOf,
  thumbnailAt,
  videosOf,
  vodMasterUrl,
  vodMasterUrls,
} from "./vods"

// Una red falsa: a GQL contesta lo que se le dé; a lo demás, el texto de `files` por URL.
const fakeRed = (gql: unknown, files: Record<string, string> = {}) => {
  const bodies: unknown[] = []
  const red = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === "https://gql.twitch.tv/gql") {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json(gql)
    }
    return new Response(files[url] ?? "", { status: files[url] === undefined ? 404 : 200 })
  })
  return { bodies, red }
}

describe("videosOf", () => {
  it("lee el canal y sus vídeos, sin los que no tienen un id válido", async () => {
    const { bodies, red } = fakeRed({
      data: {
        user: {
          displayName: "Ibai",
          id: "83232866",
          login: "ibai",
          profileImageURL: "https://x/ibai.png",
          videos: {
            edges: [
              {
                node: {
                  createdAt: "2026-10-18T17:34:21Z",
                  game: { displayName: "League of Legends" },
                  id: "2904365699",
                  lengthSeconds: 11919,
                  previewThumbnailURL: "https://x/thumb0-320x180.jpg",
                  seekPreviewsURL: "https://x/storyboards/2904365699-info.json",
                  title: "Worlds",
                  viewCount: 388091,
                },
              },
              { node: { id: "no-es-un-id" } },
              { node: { id: "2", previewThumbnailURL: "https://x/404_processing_320x180.png" } },
            ],
          },
        },
      },
    })
    const result = await videosOf("Ibai", { red })
    expect(result?.owner).toEqual({
      avatar: "https://x/ibai.png",
      displayName: "Ibai",
      id: "83232866",
      login: "ibai",
    })
    expect(result?.videos.map((video) => video.id)).toEqual(["2904365699", "2"])
    expect(result?.videos[0]).toMatchObject({
      category: "League of Legends",
      seconds: 11919,
    })
    expect(result?.videos[1]?.thumbnail).toBeNull()
    expect(bodies[0]).toMatchObject({ variables: { login: "ibai" } })
  })

  it("null si el canal no existe", async () => {
    expect(await videosOf("nadie", { red: fakeRed({ data: { user: null } }).red })).toBeNull()
  })
})

describe("vodMasterUrl", () => {
  it("un POST para las visibles, sin desplazar las respuestas si falta una", async () => {
    const access = (signature: string) => ({
      data: { videoPlaybackAccessToken: { signature, value: "{}" } },
    })
    const { bodies, red } = fakeRed([access("a"), { errors: [{}] }, access("c")])
    const urls = await vodMasterUrls("1", ["2", "3"], red)
    expect(red).toHaveBeenCalledOnce()
    expect(bodies).toMatchObject([["1", "2", "3"].map((id) => ({ variables: { id } }))])
    expect(
      Array.from(urls, ([id, url]) => [id, new URL(url).searchParams.get("sig")]).sort(),
    ).toEqual([
      ["1", "a"],
      ["3", "c"],
    ])
  })

  it("sin una respuesta por consulta no atribuye el acceso de otra tarjeta a la primera", async () => {
    const { red } = fakeRed([
      { data: { videoPlaybackAccessToken: { signature: "s", value: "{}" } } },
    ])
    expect((await vodMasterUrls("1", ["2"], red)).size).toBe(0)
  })

  it("la lista maestra de usher con el token del vídeo", async () => {
    const { red } = fakeRed({ data: { videoPlaybackAccessToken: { signature: "s", value: "{}" } } })
    const url = new URL(await vodMasterUrl("2904365699", red))
    expect(url.origin + url.pathname).toBe("https://usher.ttvnw.net/vod/2904365699.m3u8")
    expect(url.searchParams.get("sig")).toBe("s")
  })
})

describe("miniaturas de la barra", () => {
  const info = JSON.stringify([
    {
      cols: 5,
      count: 200,
      height: 90,
      images: ["v-low-0.jpg"],
      interval: 60,
      rows: 40,
      width: 160,
    },
    {
      cols: 5,
      count: 200,
      height: 124,
      images: ["v-high-0.jpg", "v-high-1.jpg", "v-high-2.jpg", "v-high-3.jpg"],
      interval: 60,
      rows: 10,
      width: 220,
    },
  ])

  it("elige la de más calidad, con las hojas junto a info.json", async () => {
    const board = await storyboardOf(
      "https://cdn/s/storyboards/v-info.json",
      fakeRed({}, { "https://cdn/s/storyboards/v-info.json": info }).red,
    )
    expect(board).toMatchObject({ cols: 5, rows: 10, width: 220 })
    expect(board?.sheets[1]).toBe("https://cdn/s/storyboards/v-high-1.jpg")
  })

  it("sitúa cada segundo en su hoja, fila y columna", async () => {
    const board = await storyboardOf(
      "https://cdn/s/storyboards/v-info.json",
      fakeRed({}, { "https://cdn/s/storyboards/v-info.json": info }).red,
    )
    if (board === null) throw new Error("sin miniaturas")
    expect(thumbnailAt(board, 0)).toEqual({ col: 0, row: 0, sheet: board.sheets[0] })
    // Minuto 57: la miniatura 57, en la segunda hoja (50 por hoja), la 7.ª: fila 1, columna 2.
    expect(thumbnailAt(board, 57 * 60 + 30)).toEqual({ col: 2, row: 1, sheet: board.sheets[1] })
    // Más allá del final, la última.
    expect(thumbnailAt(board, 10 ** 6)).toEqual({ col: 4, row: 9, sheet: board.sheets[3] })
  })
})

describe("commentsFrom", () => {
  it("lee los mensajes con su posición, sus insignias y sus emotes de Twitch", async () => {
    const { bodies, red } = fakeRed({
      data: {
        video: {
          comments: {
            edges: [
              {
                node: {
                  commenter: { displayName: "Pepe", id: "1", login: "pepe" },
                  contentOffsetSeconds: 583,
                  id: "c1",
                  message: {
                    fragments: [
                      { emote: null, text: "hola " },
                      { emote: { emoteID: "25", id: "x" }, text: "Kappa" },
                    ],
                    userBadges: [{ setID: "subscriber", version: "0" }],
                    userColor: "#FF0000",
                  },
                },
              },
              { node: { id: "sin-autor" } },
            ],
          },
        },
      },
    })
    const comments = await commentsFrom("2904365699", 600.7, red)
    expect(comments).toEqual([
      {
        badges: [{ setId: "subscriber", version: "0" }],
        color: "#FF0000",
        displayName: "Pepe",
        fragments: [
          { emoteId: null, text: "hola " },
          { emoteId: "25", text: "Kappa" },
        ],
        id: "c1",
        login: "pepe",
        offset: 583,
        userId: "1",
      },
    ])
    expect(bodies[0]).toMatchObject({
      variables: { contentOffsetSeconds: 600, videoID: "2904365699" },
    })
  })
})

describe("liveArchive", () => {
  // GQL contesta por orden: primero la emisión, luego el token del VOD.
  const sequence = (...answers: unknown[]) =>
    vi.fn(async () => {
      const answer = answers.shift()
      return answer instanceof Error ? Promise.reject(answer) : Response.json(answer)
    })
  const stream = {
    data: {
      user: {
        stream: {
          archiveVideo: { id: "2913105176", recordedAt: "2026-10-28T15:27:50Z" },
          createdAt: "2026-10-28T15:27:12Z",
        },
      },
    },
  }
  const token = (chansub: unknown) => ({
    data: {
      videoPlaybackAccessToken: { signature: "s", value: JSON.stringify({ chansub }) },
    },
  })

  it("el lote comparte la primera con la barra por red y no sale si esta ya dio el acceso", async () => {
    const access = token({ restricted_bitrates: [] })
    const a = sequence(stream, access)
    const b = sequence([access, access], stream)
    await liveArchive("canal", a)
    expect((await vodMasterUrls("2913105176", ["2"], b)).size).toBe(2)
    expect((await vodMasterUrls("2913105176", ["2"], a)).size).toBe(1)
    expect((await liveArchive("canal", b))?.archiveId).toBe("2913105176")
    expect(a).toHaveBeenCalledTimes(2)
    expect(b).toHaveBeenCalledTimes(2)
  })

  it("la barra aprovecha el token de la primera tarjeta visible y comprueba sus restricciones", async () => {
    for (const restricted of [[], ["chunked"]]) {
      const red = sequence(token({ restricted_bitrates: restricted }), stream)
      await vodMasterUrl("2913105176", red)
      expect((await liveArchive("canal", red))?.archiveId).toBe(
        restricted.length ? null : "2913105176",
      )
      expect(red).toHaveBeenCalledTimes(2)
    }
  })

  it("aprovecha la comprobación de la barra una sola vez, sin volver a pedir el token del VOD", async () => {
    const red = sequence(stream, token({ restricted_bitrates: [] }), token({}))
    const archive = await liveArchive("canal", red)
    expect(archive?.archiveId).toBe("2913105176")
    const first = new URL(await vodMasterUrl("2913105176", red))
    expect(first.pathname).toBe("/vod/2913105176.m3u8")
    expect(red).toHaveBeenCalledTimes(2)
    await vodMasterUrl("2913105176", red)
    expect(red).toHaveBeenCalledTimes(3)
  })

  it("no comparte la respuesta con otro vídeo, otra red ni una apertura tardía", async () => {
    const red = sequence(stream, token({ restricted_bitrates: [] }), token({}), token({}))
    const other = sequence(token({}))
    vi.useFakeTimers()
    try {
      await liveArchive("canal", red)
      await vodMasterUrl("2913105176", other)
      expect(other).toHaveBeenCalledOnce()
      await vodMasterUrl("100", red)
      expect(red).toHaveBeenCalledTimes(3)
      vi.advanceTimersByTime(10_000)
      await vodMasterUrl("2913105176", red)
      expect(red).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it("un fallo o una restricción nueva invalida la respuesta anterior del mismo vídeo", async () => {
    for (const result of [new Error("sin red"), token({ restricted_bitrates: ["chunked"] })]) {
      const red = sequence(stream, token({ restricted_bitrates: [] }), stream, result, token({}))
      await liveArchive("canal", red)
      await liveArchive("canal", red)
      await vodMasterUrl("2913105176", red)
      expect(red).toHaveBeenCalledTimes(5)
    }
  })

  it("con el VOD que graba la emisión, si se ve como invitado", async () => {
    const red = sequence(stream, token({ restricted_bitrates: [] }))
    expect(await liveArchive("Canal", red)).toEqual({
      archiveId: "2913105176",
      recordedAt: "2026-10-28T15:27:50Z",
      startedAt: "2026-10-28T15:27:12Z",
    })
  })

  it("sin VOD si es solo para suscriptores: retroceder abriría uno que no se puede ver", async () => {
    const red = sequence(
      stream,
      token({ restricted_bitrates: ["160p30", "720p60", "audio_only", "chunked"] }),
    )
    expect((await liveArchive("jaimemellado_", red))?.archiveId).toBeNull()
  })

  it("si no se puede comprobar, el VOD, como antes", async () => {
    const red = sequence(stream, new Error("sin red"))
    expect((await liveArchive("canal", red))?.archiveId).toBe("2913105176")
  })
})
