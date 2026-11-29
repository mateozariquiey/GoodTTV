import { describe, expect, it } from "vitest"
import {
  createSyncCode,
  deriveSyncKeys,
  formatSyncCode,
  openText,
  parseSyncCode,
  sealText,
} from "./codigo"

const secret = (fill: number): Uint8Array => new Uint8Array(15).fill(fill)

describe("el código de la sincronización", () => {
  it("son 25 letras en grupos de 5, sin las que se confunden", () => {
    expect(createSyncCode()).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){4}[0-9A-HJKMNP-TV-Z]{5}$/)
  })

  it("se lee igual escrito con minúsculas, espacios, sin guiones o con O, I y L", () => {
    const code = formatSyncCode(Uint8Array.from({ length: 15 }, (_, index) => index * 17))
    const typed = code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l")
    expect(formatSyncCode(parseSyncCode(typed) ?? secret(0))).toBe(code)
    expect(parseSyncCode(code.replaceAll("-", ""))).toEqual(parseSyncCode(code))
  })

  it("una errata, una letra de menos o una que no existe no son un código", () => {
    const code = createSyncCode()
    const wrong = `${code[0] === "A" ? "B" : "A"}${code.slice(1)}`
    // La letra de comprobación deja pasar una errata de cada 32: con ocho distintas, alguna tiene que caer.
    const typos = [..."23456789"].map((letter) => `${letter}${code.slice(1)}`)
    expect(
      typos.filter((each) => each !== code && parseSyncCode(each) !== undefined).length,
    ).toBeLessThan(3)
    expect(parseSyncCode(code.slice(1))).toBeUndefined()
    expect(parseSyncCode(`U${wrong.slice(1)}`)).toBeUndefined()
    expect(parseSyncCode("")).toBeUndefined()
  })
})

describe("las claves y el cifrado", () => {
  it("del mismo código salen las mismas claves, y de otro, otras", async () => {
    const [a, again, b] = await Promise.all([secret(1), secret(1), secret(2)].map(deriveSyncKeys))
    expect(a?.publicKey).toMatch(/^[0-9a-f]{64}$/)
    expect(again?.publicKey).toBe(a?.publicKey)
    expect(b?.publicKey).not.toBe(a?.publicKey)
  })

  it("lo cifrado lo abre quien tiene el código, y nadie más", async () => {
    const [mine, other] = await Promise.all([deriveSyncKeys(secret(1)), deriveSyncKeys(secret(2))])
    const text = JSON.stringify({ canal: "ibai", notas: "ñ€".repeat(5000) })
    const sealed = await sealText(mine, text)
    expect(sealed).not.toContain("ibai")
    expect(await openText(mine, sealed)).toBe(text)
    expect(await openText(other, sealed)).toBeUndefined()
  })

  it("cada vez sale distinto (otro vector), y lo retocado no se abre", async () => {
    const keys = await deriveSyncKeys(secret(1))
    const [one, two] = await Promise.all([sealText(keys, "hola"), sealText(keys, "hola")])
    expect(one).not.toBe(two)
    const flipped = `${one.slice(0, 20)}${one[20] === "A" ? "B" : "A"}${one.slice(21)}`
    expect(await openText(keys, flipped)).toBeUndefined()
    expect(await openText(keys, "esto no es base64 ¡!")).toBeUndefined()
  })
})
