import type { SyncJoinResult, SyncStatus } from "@goodttv/contratos"
import { useCallback, useEffect, useMemo, useState } from "react"
import { idiomaActual, t } from "./idioma"

// La sincronización con los otros dispositivos de la persona (D57; la extensión y Android), para sus pantallas: el
// estado y las acciones de Ajustes, y enterarse de lo que llega de otro dispositivo. La hace @goodttv/servicios
// (sync/motor.ts), detrás de window.api.sync; en la TV no existe.

type JoinFailure = Extract<SyncJoinResult, { readonly joined: false }>["reason"]

export type SyncControls = {
  readonly busy: boolean
  readonly disable: () => Promise<void>
  // false si no se ha activado: el navegador no ha dado su permiso.
  readonly enable: () => Promise<boolean>
  // Por qué no se pudo, o undefined si ya está sincronizando.
  readonly join: (code: string) => Promise<JoinFailure | undefined>
  readonly now: () => Promise<void>
  readonly status: SyncStatus | undefined // undefined mientras se lee
}

// undefined en una versión sin sincronización.
export const useSync = (): SyncControls | undefined => {
  const [status, setStatus] = useState<SyncStatus>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const { sync } = window.api
    if (sync === undefined) return undefined
    let active = true
    const read = (): void => {
      void sync.status().then(
        (next) => {
          if (active) setStatus(next)
        },
        () => undefined,
      )
    }
    read()
    const stop = sync.onChange(read)
    return () => {
      active = false
      stop()
    }
  }, [])
  const run = useCallback(async <Result>(action: () => Promise<Result>): Promise<Result> => {
    setBusy(true)
    try {
      return await action()
    } finally {
      setBusy(false)
    }
  }, [])
  const { sync } = window.api
  if (sync === undefined) return undefined
  return {
    busy,
    disable: () => run(async () => setStatus(await sync.disable())),
    enable: () =>
      run(async () => {
        const next = await sync.enable()
        setStatus(next)
        return next.kind === "on"
      }),
    join: (code) =>
      run(async () => {
        const result = await sync.join(code)
        if (!result.joined) return result.reason
        setStatus(result.status)
        return undefined
      }),
    now: () => run(async () => setStatus(await sync.now())),
    status,
  }
}

// Por qué no se pudo unir, para decirlo.
export const syncJoinFailure = (reason: JoinFailure): string =>
  reason === "codigo"
    ? t("Eso no es un código de sincronización: son 25 letras y números.")
    : reason === "vacio"
      ? t(
          "No hay nada con ese código. Revísalo, y abre GoodTTV en el dispositivo que lo creó, para que publique lo suyo.",
        )
      : reason === "permiso"
        ? t("Sin ese permiso, Firefox no deja sincronizar.")
        : t("No se pudo conectar con ningún relay. Inténtalo otra vez.")

// Lo que dice Ajustes, igual en la extensión y en Android.
export const syncIntro = (): string =>
  t(
    "Sincroniza tus canales fijados, «Seguir viendo» y por dónde va cada vídeo entre tus dispositivos con GoodTTV.",
  )

// Qué sale del dispositivo y quién lo ve: se dice antes de activarla, y sigue a la vista después.
export const syncPrivacy = (): string =>
  t(
    "Va cifrado de extremo a extremo por relays públicos de Nostr: GoodTTV no tiene servidores. Los relays no pueden leer qué ves, pero sí ven la dirección IP de cada dispositivo y cuándo sincroniza. Al dejar de sincronizar se pide a los relays que borren lo de este dispositivo, y lo guardado aquí se queda.",
  )

export const syncCodeHint = (): string =>
  t(
    "Escríbelo en GoodTTV en el otro dispositivo, en «Ya está activada en otro». Quien tenga el código puede leer lo sincronizado: si lo ha visto alguien más, deja de sincronizar en todos tus dispositivos y actívala otra vez, con un código nuevo.",
  )

// La hora de la última sincronización, para Ajustes.
export const syncedAtText = (syncedAt: number | null): string =>
  syncedAt === null
    ? t("Aún no se ha sincronizado.")
    : t("Última sincronización: {hora}.", {
        hora: new Date(syncedAt).toLocaleTimeString(idiomaActual(), {
          hour: "2-digit",
          minute: "2-digit",
        }),
      })

// Cuenta las veces que ha llegado algo de otro dispositivo: quien pinta lo guardado («Seguir viendo», los vídeos a
// medias) lo vuelve a leer al cambiar.
export const useSyncedVersion = (): number => {
  const [version, setVersion] = useState(0)
  useEffect(
    () =>
      window.api.sync?.onChange((change) => {
        if (change === "datos") setVersion((current) => current + 1)
      }),
    [],
  )
  return version
}

// Si ya se puede decidir dónde reanudar un VOD (key: su id): sin sincronización, enseguida; con ella, cuando acaba la
// ronda en curso, o tras su plazo (1,5 s). Así, al abrirlo nada más volver a la app, empieza donde se dejó en el otro
// dispositivo, y no donde se quedó en este. Con un destino explícito (key nula) no hay que esperar.
export const useSyncSettled = (key: string | null): boolean => {
  // La espera pertenece a cada apertura. Si B sigue pendiente al volver a A, el último
  // vídeo listo aún es A, pero la primera apertura de A ya no sirve para reanudarlo.
  const opening = useMemo(() => ({ key }), [key])
  const [settled, setSettled] = useState<typeof opening>()
  const { sync } = window.api
  useEffect(() => {
    if (opening.key === null || sync === undefined) return undefined
    let active = true
    void sync.settled().then(() => {
      if (active) setSettled(opening)
    })
    return () => {
      active = false
    }
  }, [opening, sync])
  return key === null || sync === undefined || settled === opening
}
