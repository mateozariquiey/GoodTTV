import type { AppApi } from "@goodttv/contratos"
import { pinStore, vodProgressStore } from "@goodttv/interfaz"
import {
  createPageApi,
  type PageApiOptions,
  pageStorage,
  parseSyncCode,
  resolveClientId,
  TWITCH_CHAT_SCOPES,
} from "@goodttv/servicios"
import { guestChannels, guestVods } from "@goodttv/sin-anuncios"
import { storageText, storageTokens } from "./storage"
import { createWakeLock } from "./wake-lock"

type SyncApi = NonNullable<AppApi["sync"]>

const SYNC_KEY = "sincronizacion"

// Firefox pregunta a la persona antes de que la extensión envíe fuera lo que ve (data_collection_permissions, en el
// manifest): al activar la sincronización, y lo retira al dejarla. Hay que pedirlo dentro del clic, sin esperas antes.
// Si no lo da, o Firefox no deja pedirlo, no se sincroniza. Chrome no tiene ese permiso.
const FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:")
const SYNC_CONSENT = { data_collection: ["browsingActivity"] } as chrome.permissions.Permissions
const syncConsent = (): Promise<boolean> =>
  FIREFOX ? chrome.permissions.request(SYNC_CONSENT).catch(() => false) : Promise.resolve(true)
// Antes de cada ronda: la persona puede retirarlo cuando quiera (about:addons), y sin él no sale nada.
const syncAllowed = (): Promise<boolean> =>
  chrome.permissions.getAll().then(
    (granted) =>
      (granted as { readonly data_collection?: readonly string[] }).data_collection?.includes(
        "browsingActivity",
      ) === true,
    () => false,
  )

const dataAt = (text: unknown): unknown => {
  try {
    return (JSON.parse(String(text)) as { readonly dataAt?: unknown }).dataAt
  } catch {
    return undefined
  }
}

// La sincronización (D57) en la extensión: su estado va en chrome.storage.local, común a las pestañas, así que cada
// una se entera por ahí de lo que hace cualquiera, ella incluida (onChanged también avisa a la que escribe): del estado
// y de que ha llegado algo de otro dispositivo (dataAt). Y con el permiso de Firefox por delante.
const extensionSync = (sync: SyncApi): SyncApi => {
  const listeners = new Set<(change: "datos" | "estado") => void>()
  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes[SYNC_KEY]
    if (area !== "local" || change === undefined) return
    const data = dataAt(change.newValue)
    const kinds =
      data != null && data !== dataAt(change.oldValue)
        ? (["datos", "estado"] as const)
        : (["estado"] as const)
    for (const kind of kinds) for (const listener of listeners) listener(kind)
    // Desactivada desde otra pestaña: esta cierra sus suscripciones a los relays (lo hace al leer el estado).
    void sync.status()
  })
  // Y si la persona retira el permiso en Firefox, se cierran en el momento, y una ronda lo dice en Ajustes.
  if (FIREFOX) {
    chrome.permissions.onRemoved.addListener(() => {
      void sync.status() // cierra ya las suscripciones si falta el permiso
      void sync.now()
    })
  }
  return {
    ...sync,
    disable: async () => {
      const status = await sync.disable()
      if (FIREFOX) await chrome.permissions.remove(SYNC_CONSENT).catch(() => undefined)
      return status
    },
    enable: async () => ((await syncConsent()) ? sync.enable() : sync.status()),
    // El permiso, solo con algo que parezca un código: una errata no hace salir la ventana de Firefox.
    join: async (code) => {
      if (parseSyncCode(code) === undefined) return { joined: false, reason: "codigo" }
      if (!(await syncConsent())) return { joined: false, reason: "permiso" }
      const result = await sync.join(code)
      // Sin unirse, el permiso recién dado no se queda puesto (salvo que otra pestaña la haya activado mientras tanto).
      if (!result.joined && FIREFOX && (await sync.status()).kind === "off") {
        await chrome.permissions.remove(SYNC_CONSENT).catch(() => undefined)
      }
      return result
    },
    // «Sincronizar ahora» vuelve a pedir el permiso si falta (lo dice el aviso): está dentro de un clic.
    now: async () => {
      await syncConsent()
      return sync.now()
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

// window.api de la extensión (createPageApi, de @goodttv/servicios): la sesión y los datos en chrome.storage.local,
// Inicio de la última vez en localStorage y la pantalla encendida con la Wake Lock API. lab: la sesión y lo de
// localStorage en otro sitio (la cuenta falsa del laboratorio, twitch-falso.ts).
export const createExtensionApi = (
  lab: Partial<Pick<PageApiOptions, "homeStorage" | "tokens">> = {},
): AppApi => {
  const api = createPageApi({
    // Buscar canales con la relevancia de twitch.tv y sin cuenta, como invitado.
    channels: guestChannels,
    // Un fork compila con VITE_TWITCH_CLIENT_ID; si no, el del proyecto.
    clientId: resolveClientId(undefined, import.meta.env["VITE_TWITCH_CLIENT_ID"]),
    homeStorage: pageStorage(),
    localData: storageText(chrome.storage.local, "local-data"),
    // También escribe en el chat (CHAT-1, D24).
    scopes: TWITCH_CHAT_SCOPES,
    setWatching: createWakeLock().setWatching,
    // «Seguir viendo» y los fijados, con los otros dispositivos de la persona (D57).
    sync: {
      ...(FIREFOX ? { allowed: syncAllowed } : {}),
      pins: pinStore(),
      settings: storageText(chrome.storage.local, SYNC_KEY),
      vods: vodProgressStore(),
    },
    tokens: storageTokens(chrome.storage.local, "twitch-token"),
    version: chrome.runtime.getManifest().version,
    // Los VOD (VOD-1), como invitado: la página no está sujeta a CORS con los permisos de la extensión.
    vods: guestVods,
    ...lab,
  })
  return api.sync === undefined ? api : { ...api, sync: extensionSync(api.sync) }
}
