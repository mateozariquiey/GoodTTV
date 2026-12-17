// @vitest-environment jsdom

import type { VideoDetail } from "@goodttv/contratos"
import { saveVodProgress, vodDetail, vodProgress, vodProgressStore } from "@goodttv/interfaz"
import { act, createElement, useEffect, useRef } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { android } from "../api"
import { recibirFichaVod, seguirVod, useDeslizarParaVolver, useMedia3Vod } from "./media3"

vi.mock("../api", () => ({
  android: {
    canalMinimizar: vi.fn(),
    videoZona: vi.fn(),
    vodAbrir: vi.fn(),
    vodIrA: vi.fn(),
    vodPreparar: vi.fn(),
  },
}))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it("desplaza el vídeo con la pantalla sin medir cada paso y lo centra si se interrumpe el regreso", () => {
  vi.useFakeTimers()
  vi.stubGlobal("devicePixelRatio", 2.5)
  const volver = vi.fn()
  const video = document.createElement("div")
  const pantalla = document.createElement("div")
  pantalla.appendChild(video)
  const medir = vi
    .spyOn(video, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0.125, 384, 216.25))
  const Canal = () => {
    useDeslizarParaVolver(useRef(video), useRef(pantalla), volver, true)
    return null
  }
  const root = createRoot(document.createElement("div"))
  const dedo = (type: string, clientY: number) => {
    video.dispatchEvent(
      new PointerEvent(type, { clientY, isPrimary: true, pointerId: 1, pointerType: "touch" }),
    )
  }
  try {
    act(() => root.render(createElement(Canal)))
    dedo("pointerdown", 10)
    for (let y = 25; y <= 55; y += 5) dedo("pointermove", y)
    expect(medir).toHaveBeenCalledTimes(1)
    expect(pantalla.style.transform).toBe("translateY(45px)")
    expect(android.videoZona).toHaveBeenLastCalledWith(0, 113, 960, 540)
    dedo("pointercancel", 55)
    vi.advanceTimersByTime(35)
    dedo("pointerdown", 30)
    dedo("pointerup", 30)
    vi.advanceTimersByTime(200)
    expect(pantalla.style.transform).toBe("")
    expect(android.videoZona).toHaveBeenLastCalledWith(0, 0, 960, 541)
    expect(volver).not.toHaveBeenCalled()
    dedo("pointerdown", 10)
    dedo("pointermove", 35)
    dedo("pointerup", 35)
    vi.advanceTimersByTime(200)
    expect(pantalla.style.transform).toBe("")
    expect(volver).not.toHaveBeenCalled()
    dedo("pointerdown", 10)
    dedo("pointermove", 40)
    dedo("pointerup", 130)
    expect(volver).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
  }
})

const fichaDe = (id: string): VideoDetail => ({
  id,
  title: "Prueba",
  seconds: 3600,
  createdAt: "2026-01-01",
  views: 1,
  category: null,
  thumbnail: null,
  storyboard: null,
  owner: { id: "1", displayName: "Canal", login: "canal", avatar: null },
})

const avisosDe =
  (id: string) =>
  (posicion: number, pausado = false, esperando = false, saltoManual = false) =>
    act(() => {
      const detail = {
        vod: id,
        fase: "reproduciendo",
        posicion,
        pausado,
        esperando,
        saltoManual,
        duracion: 3600,
        velocidad: 1,
      }
      dispatchEvent(new CustomEvent("goodttv-reproductor", { detail }))
    })

it.each([
  { id: "91", hasta: 3590, arranque: 0, ficha: "en la primera visita" },
  { id: "92", hasta: 2400, arranque: 2395, ficha: "en la primera visita" },
  { id: "93", hasta: 3590, arranque: 0, ficha: "antes de guardar" },
  { id: "94", hasta: 3590, arranque: 0, ficha: "antes de pausar" },
  { id: "95", hasta: 3590, arranque: 0, ficha: "después de pausar" },
  { id: "96", hasta: 605, arranque: 600, ficha: "tras volver al principio" },
  { id: "97", hasta: 3590, arranque: 0, ficha: "tras volver al principio" },
  { id: "98", hasta: 3590, arranque: 0, ficha: "antes de saltar en marcha" },
])(
  "al reabrir en $arranque con ficha recibida $ficha distingue el arranque de un salto ($hasta)",
  async ({ id, hasta, arranque, ficha: cuando }) => {
    const ficha = fichaDe(id)
    vi.stubGlobal("api", {
      vods: { get: async () => ficha, playback: async () => "https://usher/video.m3u8" },
    })
    vi.mocked(android.vodPreparar).mockReturnValue(false)
    let irA: (segundos: number) => void
    const Pantalla = () => {
      irA = useMedia3Vod(id, null, useRef(null)).irA
      useEffect(() => seguirVod(id, true), [])
      return null
    }
    const avisar = avisosDe(id)
    const root = createRoot(document.createElement("div"))
    try {
      await act(async () => root.render(createElement(Pantalla)))
      if (cuando === "en la primera visita") recibirFichaVod(ficha)
      const completar = async () => {
        const video = await vodDetail(id)
        if (!video) throw new Error("Falta la ficha de prueba")
        recibirFichaVod(video)
      }
      avisar(0)
      avisar(hasta, true)
      const guardado = vodProgress(id)
      expect(guardado?.at).toBe(cuando === "en la primera visita" ? hasta : undefined)
      await act(async () => root.render(null))
      await act(async () => root.render(createElement(Pantalla)))
      expect(android.vodAbrir).toHaveBeenLastCalledWith(id, expect.any(String), arranque, true)
      avisar(arranque)
      expect(vodProgress(id)).toEqual(guardado)
      const saltar = (destino: number, pausado: boolean) => {
        act(() => irA(destino))
        expect(android.vodIrA).toHaveBeenLastCalledWith(destino)
        // Puede llegar un aviso anterior de Media3 antes de que Kotlin procese la orden.
        avisar(cuando === "antes de saltar en marcha" ? 10.2 : arranque, pausado)
        expect(vodProgress(id)?.at).toBe(cuando === "tras volver al principio" ? undefined : hasta)
        avisar(destino, pausado, true, true)
      }
      if (cuando === "tras volver al principio") {
        saltar(0, true)
        await completar()
        expect(vodProgress(id)?.at).toBe(0)
      } else if (cuando === "en la primera visita") {
        if (arranque === 0) {
          avisar(0.8, true)
          saltar(0, true)
          expect(vodProgress(id)?.at).toBe(0)
        }
      } else if (cuando === "antes de saltar en marcha") {
        await completar()
        avisar(5.1)
        saltar(4, false)
        expect(vodProgress(id)?.at).toBe(4)
      } else {
        if (cuando === "antes de guardar") await completar()
        avisar(5.1)
        if (cuando === "antes de pausar") await completar()
        avisar(7, true)
        if (cuando === "después de pausar") await completar()
        expect(vodProgress(id)?.at).toBe(hasta)
        if (cuando === "antes de pausar") {
          saltar(5, true)
          expect(vodProgress(id)?.at).toBe(5)
          avisar(4, true)
          expect(vodProgress(id)?.at).toBe(4)
        }
      }
      avisar(arranque + 20)
      expect(vodProgress(id)?.at).toBe(arranque + 20)
    } finally {
      act(() => root.unmount())
    }
  },
)

it.each([
  { id: "99", pendiente: false, salto: 0, imagen: 0 },
  { id: "100", pendiente: true, salto: 0, imagen: 0 },
  { id: "103", pendiente: false, salto: 3491.75, imagen: 3492.25 },
])(
  "la imagen en $imagen tras pausar durante el salto respeta el otro dispositivo (ficha pendiente $pendiente)",
  async ({ id, pendiente, salto, imagen }) => {
    const ficha = fichaDe(id)
    const avisar = avisosDe(id)
    const changed = vi.fn()
    vi.stubGlobal("api", { sync: { changed }, vods: { get: async () => ficha } })
    const historial = vodProgressStore()
    const reloj = vi.spyOn(Date, "now")
    saveVodProgress(ficha, 605, null, localStorage, 4000)
    const remoto = historial.read()
    expect(remoto).toHaveLength(1)
    localStorage.clear()
    seguirVod(id, true)
    if (!pendiente) recibirFichaVod(ficha)
    reloj.mockReturnValue(1000)
    avisar(0)
    avisar(2400)
    reloj.mockReturnValue(2000)
    avisar(salto, false, true, true)
    reloj.mockReturnValue(2500)
    avisar(salto, true, true)
    const urgente = changed.mock.lastCall
    const alPausar = vodProgress(id)
    reloj.mockReturnValue(4000)
    historial.write(remoto)
    reloj.mockReturnValue(7000)
    avisar(imagen, true)
    if (pendiente) await vodDetail(id)
    expect(vodProgress(id)).toMatchObject({ at: 605, updatedAt: 4000 })
    expect(urgente).toEqual([true])
    if (!pendiente) expect(alPausar).toMatchObject({ at: salto, updatedAt: 2000 })
    avisar(salto + 2, true)
    expect(vodProgress(id)).toMatchObject({ at: salto + 2, updatedAt: 7000 })
  },
)

it.each([
  { id: "101", desde: 4.5, hasta: 14.5, pausa: 15.25, salto: true },
  { id: "102", desde: 3486.75, hasta: 3491.75, pausa: 3492.25, salto: false },
])(
  "una pausa en $pausa actualiza «Seguir viendo» aunque haya pasado menos de un segundo",
  ({ id, desde, hasta, pausa, salto }) => {
    vi.stubGlobal("api", {})
    const avisar = avisosDe(id)
    seguirVod(id, true)
    recibirFichaVod(fichaDe(id))
    avisar(desde)
    avisar(hasta, false, salto, salto)
    avisar(hasta)
    expect(vodProgress(id)?.at).toBe(salto ? undefined : hasta)
    avisar(pausa, true)
    expect(vodProgress(id)?.at).toBe(pausa)
  },
)
