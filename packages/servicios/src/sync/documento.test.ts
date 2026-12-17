import type { RecentChannel, VodProgress } from "@goodttv/contratos"
import { describe, expect, it } from "vitest"
import { docText, mergePins, mergeRecents, mergeVods, parseDoc } from "./documento"

const recent = (
  login: string,
  watchedAt: number,
  more: Partial<RecentChannel> = {},
): RecentChannel => ({
  displayName: login,
  login,
  watchedAt,
  ...more,
})

const vod = (
  id: string,
  at: number,
  updatedAt: number,
  more: Partial<VodProgress> = {},
): VodProgress => ({
  at,
  createdAt: "2026-11-01T10:00:00Z",
  displayName: "Canal",
  id,
  login: "canal",
  seconds: 3600,
  thumbnail: "https://static-cdn.jtvnw.net/x.jpg",
  title: "Un vídeo",
  updatedAt,
  ...more,
})

describe("juntar los recientes de varios dispositivos", () => {
  it("de cada canal, lo más reciente, y del más reciente al más antiguo", () => {
    const merged = mergeRecents([
      [recent("uno", 10), recent("dos", 5)],
      [recent("dos", 20), recent("tres", 1)],
    ])
    expect(merged.map((each) => [each.login, each.watchedAt])).toEqual([
      ["dos", 20],
      ["uno", 10],
      ["tres", 1],
    ])
  })

  it("lo que le falta a la entrada más reciente (foto, id, nombre de verdad) sale de la anterior", () => {
    const known = recent("rubius", 10, {
      displayName: "Rubius",
      profileImageUrl: "https://static-cdn.jtvnw.net/rubius.png",
      userId: "39276140",
    })
    // Abierto después por su dirección en otro dispositivo: solo el nombre de usuario.
    const [merged] = mergeRecents([[known], [recent("rubius", 20)]])
    expect(merged).toEqual({ ...known, watchedAt: 20 })
  })

  it("da lo mismo en cualquier orden, de una vez o por partes, y repetido", () => {
    const a = [recent("uno", 10, { userId: "1" }), recent("dos", 7)]
    const b = [recent("uno", 10, { displayName: "Uno" }), recent("tres", 9)]
    const c = [recent("dos", 7, { displayName: "Dos", userId: "2" })]
    const all = docText({ recents: mergeRecents([a, b, c]), vods: [] })
    expect(docText({ recents: mergeRecents([c, b, a]), vods: [] })).toBe(all)
    expect(docText({ recents: mergeRecents([mergeRecents([a, b]), c]), vods: [] })).toBe(all)
    expect(docText({ recents: mergeRecents([a, mergeRecents([c, b]), a]), vods: [] })).toBe(all)
  })

  it("se queda con los 20 más recientes", () => {
    const many = Array.from({ length: 30 }, (_, index) => recent(`canal${index}`, index))
    const merged = mergeRecents([many.slice(0, 15), many.slice(15)])
    expect(merged).toHaveLength(20)
    expect(merged[0]?.login).toBe("canal29")
    expect(merged.at(-1)?.login).toBe("canal10")
  })
})

describe("juntar por dónde va cada vídeo", () => {
  it("de cada vídeo, la posición guardada más tarde, aunque sea anterior en el vídeo", () => {
    const merged = mergeVods([
      [vod("1", 1800, 100), vod("2", 60, 50)],
      [vod("1", 300, 200), vod("3", 10, 10)],
    ])
    expect(merged.map((each) => [each.id, each.at])).toEqual([
      ["1", 300],
      ["2", 60],
      ["3", 10],
    ])
  })

  it("con la misma fecha, los dos dispositivos se quedan con la misma", () => {
    const [a, b] = [vod("1", 100, 50), vod("1", 200, 50)]
    expect(mergeVods([[a], [b]])).toEqual(mergeVods([[b], [a]]))
  })

  it("se queda con los 100 más recientes", () => {
    const many = Array.from({ length: 130 }, (_, index) => vod(String(index), 60, index))
    expect(mergeVods([many.slice(0, 70), many.slice(70)])).toHaveLength(100)
  })
})

describe("lo que publica otro dispositivo", () => {
  const now = 1_000_000

  it("vuelve como se escribió", () => {
    const doc = { recents: [recent("uno", 10, { userId: "1" })], vods: [vod("1", 300, 200)] }
    expect(parseDoc(docText(doc), now)).toEqual(doc)
  })

  it("valida las decisiones por canal y una baja gana aunque otra copia marque la misma fecha", () => {
    const pin = { login: "canal", pinned: true, updatedAt: now }
    const removed = { ...pin, pinned: false }
    const text = JSON.stringify({
      v: 1,
      pins: [
        { ...pin, login: "Canal" },
        { ...pin, login: "no vale" },
        { ...pin, pinned: "true" },
        { ...pin, updatedAt: now + 3_600_000 },
      ],
    })
    const parsed = parseDoc(text, now)
    expect(parsed?.pins).toEqual([pin])
    expect(mergePins([[pin], [removed]])).toEqual([removed])
    expect(mergePins([[removed], [pin]])).toEqual([removed])
  })

  it("solo entra lo que tiene la forma de lo que guarda la app", () => {
    const text = JSON.stringify({
      recents: [
        recent("uno", 10),
        { ...recent("dos", 11), nuevo: "de una versión posterior" },
        { login: "sin fecha", displayName: "x" },
        recent("con espacios no", 12),
        recent("foto", 13, { profileImageUrl: "http://sin-cifrar.example/a.png" }),
        "texto",
      ],
      v: 1,
      vods: [
        vod("1", 300, 200),
        vod("no-es-un-id", 1, 1),
        vod("2", 1, 1, { title: "x".repeat(500) }),
        vod("3", 1, 1, { thumbnail: "javascript:alert(1)" }),
        null,
      ],
    })
    const doc = parseDoc(text, now)
    expect(doc?.recents.map((each) => each.login)).toEqual(["uno", "dos", "foto"])
    expect(doc?.recents[1]).toEqual(recent("dos", 11))
    expect(doc?.recents[2]?.profileImageUrl).toBeUndefined()
    expect(doc?.vods.map((each) => [each.id, each.thumbnail])).toEqual([
      ["1", "https://static-cdn.jtvnw.net/x.jpg"],
      ["3", null],
    ])
  })

  it("lo que viene de un reloj adelantado se deja pasar hasta que la hora lo alcanza", () => {
    const text = docText({
      recents: [recent("ahora", now + 60_000), recent("futuro", now + 3_600_000)],
      vods: [vod("1", 300, now + 3_600_000), vod("2", 300, now)],
    })
    const doc = parseDoc(text, now)
    expect(doc?.recents.map((each) => each.login)).toEqual(["ahora"])
    expect(doc?.vods.map((each) => each.id)).toEqual(["2"])
    expect(parseDoc(text, now + 3_600_000)?.recents).toHaveLength(2)
  })

  it("lo que no es un documento, o es de otro formato, no se usa", () => {
    expect(parseDoc("no es JSON", now)).toBeUndefined()
    expect(parseDoc("[]", now)).toBeUndefined()
    expect(parseDoc(JSON.stringify({ recents: [], v: 2, vods: [] }), now)).toBeUndefined()
    expect(parseDoc(JSON.stringify({ v: 1 }), now)).toEqual({ recents: [], vods: [] })
  })

  it("el documento con 2048 decisiones de fijar, recientes y vídeos cabe en el límite de descifrado", () => {
    const recents = Array.from({ length: 20 }, (_, index) =>
      recent(`canal_${String(index).padStart(18, "0")}`, index, {
        displayName: "ñ".repeat(60),
        profileImageUrl: `https://${"a".repeat(504)}`,
        userId: "9".repeat(20),
      }),
    )
    const vods = Array.from({ length: 100 }, (_, index) =>
      vod(String(index), 1, index, {
        displayName: "ñ".repeat(60),
        login: "a".repeat(25),
        thumbnail: `https://${"a".repeat(504)}`,
        title: "ñ".repeat(200),
      }),
    )
    const history = { recents: mergeRecents([recents]), vods: mergeVods([vods]) }
    expect(new TextEncoder().encode(docText(history)).length).toBeLessThan(200_000)
    const pins = Array.from({ length: 2048 }, (_, index) => ({
      login: String(index).padStart(25, "a"),
      pinned: index % 2 === 0,
      updatedAt: now,
    }))
    const text = docText({ pins, ...history })
    expect(parseDoc(text, now)?.pins).toEqual(pins)
    expect(parseDoc(text, now)?.vods).toHaveLength(100)
    expect(new TextEncoder().encode(text).length).toBeLessThan(1_000_000)
  })
})
