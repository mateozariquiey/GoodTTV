import type { TabFound, TabQuery } from "./pestanas"
import { channelFromTwitchUrl } from "./twitch-links"

// Fondo de la extensión: abre GoodTTV y pone «Abrir en GoodTTV» en el menú contextual de twitch.tv. Todo lo demás
// (directo, cuenta, chat) vive en la página, porque en Chrome el fondo es un service worker que el navegador puede
// detener.
const PAGE = chrome.runtime.getURL("goodttv.html")

const isTabFound = (value: unknown): value is TabFound =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as TabFound).tabId === "number" &&
  typeof (value as TabFound).windowId === "number"

// La pestaña de GoodTTV que ya muestra esa vista, si la hay (pestanas.ts). Sin páginas abiertas, sendMessage falla.
const findTab = async (query: TabQuery) => {
  try {
    const found: unknown = await chrome.runtime.sendMessage(query)
    return isTabFound(found) ? found : undefined
  } catch {
    return undefined
  }
}

// login: el canal que abrir; sin él, Inicio. Varias pestañas a la vez (EXT-5): si una ya lo muestra, se trae al frente;
// si no, se abre otra, junto a la pestaña desde la que se pidió.
// Las pestañas recién abiertas por vista, unos segundos: mientras cargan aún no contestan a findTab, y dos pulsaciones
// seguidas abrirían dos.
const OPENING_MS = 5000
const opening = new Map<string, { readonly at: number; readonly tab: Promise<chrome.tabs.Tab> }>()

const focus = async (tabId: number): Promise<boolean> => {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => undefined)
  if (tab === undefined) return false
  await chrome.windows.update(tab.windowId, { focused: true })
  return true
}

const recentlyOpened = (view: string): Promise<chrome.tabs.Tab> | undefined => {
  const pending = opening.get(view)
  return pending !== undefined && Date.now() - pending.at < OPENING_MS ? pending.tab : undefined
}

const openPage = async (login: string | undefined, from?: chrome.tabs.Tab): Promise<void> => {
  const view = login ?? ""
  const pending = recentlyOpened(view)
  if (pending !== undefined) {
    const tab = await pending.catch(() => undefined)
    if (tab?.id !== undefined && (await focus(tab.id))) return
    if (opening.get(view)?.tab === pending) opening.delete(view)
  }
  const found = await findTab({ goodttv: "busca", login: login ?? null })
  if (found !== undefined && (await focus(found.tabId))) return
  if (recentlyOpened(view) !== undefined) return // otra pulsación la abrió mientras se buscaba
  const beside =
    from?.id !== undefined && from.id >= 0
      ? { index: from.index + 1, openerTabId: from.id, windowId: from.windowId }
      : {}
  const tab = chrome.tabs.create({
    url: PAGE + (login === undefined ? "#/" : `#/canal/${login}`),
    ...beside,
  })
  opening.set(view, { at: Date.now(), tab })
  try {
    await tab
  } catch (error) {
    if (opening.get(view)?.tab === tab) opening.delete(view)
    console.warn("No se pudo abrir la pestaña de GoodTTV", error)
  }
}

// El idioma del menú: el de la página, que lo deja en chrome.storage porque aquí no llega localStorage (goodttv.tsx). Si
// aún no se ha abierto, el del sistema.
const LANGUAGE_KEY = "idioma-menu"
const menuTitle = async (): Promise<string> => {
  const saved: unknown = (await chrome.storage.local.get(LANGUAGE_KEY))[LANGUAGE_KEY]
  const language = typeof saved === "string" ? saved : navigator.language
  return language.toLowerCase().startsWith("es") ? "Abrir en GoodTTV" : "Open in GoodTTV"
}

// En los enlaces a twitch.tv de cualquier web y en las páginas de twitch.tv (sin tocar la página: no hay scripts de
// contenido). Fuera de la página de un canal, lleva a Inicio.
const createMenus = (): void => {
  void menuTitle().then((title) =>
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        contexts: ["link"],
        id: "abrir-enlace",
        targetUrlPatterns: [
          "https://www.twitch.tv/*",
          "https://twitch.tv/*",
          "https://m.twitch.tv/*",
        ],
        title,
      })
      chrome.contextMenus.create({
        contexts: ["page"],
        documentUrlPatterns: ["https://www.twitch.tv/*"],
        id: "abrir-pagina",
        title,
      })
    }),
  )
}

// Si la página cambia de idioma, el menú también.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || changes[LANGUAGE_KEY] === undefined) return
  void menuTitle().then((title) => {
    for (const id of ["abrir-enlace", "abrir-pagina"]) chrome.contextMenus.update(id, { title })
  })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void openPage(channelFromTwitchUrl(info.linkUrl ?? info.pageUrl), tab)
})
chrome.action.onClicked.addListener((tab) => void openPage(undefined, tab))
chrome.runtime.onStartup.addListener(createMenus)
// Al instalarla se abre: así se ve que funciona, y las pruebas de Firefox encuentran la página.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  createMenus()
  if (reason === "install") void openPage(undefined)
})
