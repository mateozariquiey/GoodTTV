import { schnorr } from "@noble/curves/secp256k1.js"
import { hkdf } from "@noble/hashes/hkdf.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"

// El código de la sincronización (D57): el secreto que comparten los dispositivos de una persona. De él salen la clave
// con la que firman en los relays (su clave pública es la dirección del grupo) y la clave con la que cifran lo que
// publican. Quien tiene el código lee y escribe lo sincronizado; los relays, no.

// 15 bytes al azar (120 bits) y una letra de comprobación, en base32 de Crockford (sin I, L, O ni U, que se confunden):
// 25 letras en grupos de 5. La de comprobación caza casi todas las erratas (31 de cada 32) antes de preguntar a nadie.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const SECRET_BYTES = 15
const SYMBOLS = (SECRET_BYTES * 8) / 5 + 1
const GROUP = 5

const checkSymbol = (secret: Uint8Array): string => ALPHABET.charAt((sha256(secret)[0] ?? 0) & 31)

export const formatSyncCode = (secret: Uint8Array): string => {
  let symbols = ""
  let bits = 0
  let pending = 0
  for (const byte of secret) {
    pending = (pending << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      symbols += ALPHABET.charAt((pending >> bits) & 31)
    }
    pending &= (1 << bits) - 1
  }
  symbols += checkSymbol(secret)
  return (symbols.match(new RegExp(`.{${GROUP}}`, "g")) ?? []).join("-")
}

export const createSyncCode = (): string =>
  formatSyncCode(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))

// El secreto de un código escrito o pegado: da igual con minúsculas, espacios o guiones, y O, I y L se leen como 0 y 1.
// undefined si no es un código (le faltan letras, o la de comprobación no cuadra).
export const parseSyncCode = (text: string): Uint8Array | undefined => {
  const symbols = text
    .toUpperCase()
    .replaceAll(/[\s-]/g, "")
    .replaceAll("O", "0")
    .replaceAll(/[IL]/g, "1")
  if (symbols.length !== SYMBOLS) return undefined
  const secret = new Uint8Array(SECRET_BYTES)
  let bits = 0
  let pending = 0
  let index = 0
  for (const symbol of symbols.slice(0, -1)) {
    const value = ALPHABET.indexOf(symbol)
    if (value < 0) return undefined
    pending = (pending << 5) | value
    bits += 5
    if (bits >= 8) {
      bits -= 8
      secret[index] = (pending >> bits) & 255
      index += 1
      pending &= (1 << bits) - 1
    }
  }
  return checkSymbol(secret) === symbols.at(-1) ? secret : undefined
}

export type SyncKeys = {
  readonly cipher: CryptoKey // AES-256-GCM
  readonly publicKey: string // la dirección del grupo en los relays (hex)
  readonly secretKey: Uint8Array // secp256k1, para firmar
}

const utf8 = new TextEncoder()

// Las dos claves, del mismo secreto pero independientes (HKDF con etiquetas distintas): saber una no da la otra.
export const deriveSyncKeys = async (secret: Uint8Array): Promise<SyncKeys> => {
  const derive = (label: string): Uint8Array<ArrayBuffer> =>
    new Uint8Array(hkdf(sha256, secret, undefined, utf8.encode(`goodttv/sync/1/${label}`), 32))
  const secretKey = derive("firma")
  const cipher = await crypto.subtle.importKey("raw", derive("cifrado"), "AES-GCM", false, [
    "decrypt",
    "encrypt",
  ])
  return { cipher, publicKey: bytesToHex(schnorr.getPublicKey(secretKey)), secretKey }
}

// Lo descomprimido no pasa de esto: un documento válido no llega (documento.test.ts), y así uno hecho para llenar la
// memoria tampoco.
const MAX_PLAIN_BYTES = 1_000_000
const IV_BYTES = 12

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  }
  return btoa(binary)
}

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

// Todo lo que sale de un flujo, hasta «limit» bytes: si hay más, lanza.
const collect = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > limit) {
      await reader.cancel()
      throw new RangeError("demasiado grande")
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

// Lo que se publica: el texto comprimido (gzip, para que quepa de sobra en cualquier relay) y cifrado con AES-GCM, con
// un vector al azar nuevo cada vez delante, en base64. El relay ve cuánto ocupa, no qué dice.
export const sealText = async (keys: SyncKeys, text: string): Promise<string> => {
  const packed = await collect(
    new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    MAX_PLAIN_BYTES,
  )
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ iv, name: "AES-GCM" }, keys.cipher, packed),
  )
  const all = new Uint8Array(IV_BYTES + sealed.length)
  all.set(iv)
  all.set(sealed, IV_BYTES)
  return toBase64(all)
}

// undefined si no lo cifró alguien con el código (AES-GCM lo comprueba: un relay no puede colar ni cambiar nada) o no
// es lo que publica sealText.
export const openText = async (keys: SyncKeys, content: string): Promise<string | undefined> => {
  try {
    const all = fromBase64(content)
    const packed = await crypto.subtle.decrypt(
      { iv: all.subarray(0, IV_BYTES), name: "AES-GCM" },
      keys.cipher,
      all.subarray(IV_BYTES),
    )
    const plain = await collect(
      new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
      MAX_PLAIN_BYTES,
    )
    return new TextDecoder().decode(plain)
  } catch {
    return undefined
  }
}
