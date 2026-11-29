// Firefox sin ventana controlado por WebDriver BiDi, sin dependencias: instala la extensión como temporal, con un
// UUID fijo para conocer la dirección de sus páginas, y evalúa código en ellas.
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { connect, launch } from "./proceso.mjs"

const EXTENSION_ID = "goodttv@mateozariquiey.github.io"
const UUID = "7d1c4c2e-5b1a-4a0e-9a7e-3f0c1b2a9e11"

// wayland: en vez de sin ventana, en el compositor del laboratorio con ese socket (GPU y decodificación por hardware).
// Sin `firefox`, el descomprimido en ~/.cache/firefox-release si existe: donde el del sistema es el snap, este no
// abre los perfiles de /tmp (docs/desarrollo.md).
const UNPACKED = join(homedir(), ".cache/firefox-release/firefox/firefox")
const defaultFirefox = () => (existsSync(UNPACKED) ? UNPACKED : "/usr/bin/firefox")

// display: en vez de sin ventana, en esa pantalla X (un Xvfb), para darle clics de verdad con xdotool: lo que Firefox solo
// deja hacer dentro de un gesto de la persona (permissions.request) no se puede simular en la página.
export const launchFirefox = async ({
  display,
  extension,
  firefox = defaultFirefox(),
  wayland,
}) => {
  const profile = await mkdtemp(join(tmpdir(), "goodttv-humo-firefox-"))
  const prefs = {
    "browser.shell.checkDefaultBrowser": false,
    "browser.startup.homepage_override.mstone": "ignore",
    "datareporting.policy.dataSubmissionEnabled": false,
    // Las pruebas buscan los textos en español. HUMO_IDIOMA=en: un sistema en otro idioma, para un recorrido.
    "intl.accept_languages": process.env.HUMO_IDIOMA ?? "es",
    "extensions.webextensions.uuids": JSON.stringify({ [EXTENSION_ID]: UUID }),
    // El permiso de datos que pide la sincronización (D57) se concede sin su ventana, que aquí nadie puede aceptar.
    "extensions.webextOptionalPermissionPrompts": false,
    "media.autoplay.default": 0,
    "media.volume_scale": "0.0", // sin sonido, aunque la página crea que suena
    "toolkit.telemetry.reportingpolicy.firstRun": false,
    // Zen: su bienvenida de un perfil nuevo tapa la ventana y estorba al cambiar de pestaña.
    "zen.welcome-screen.seen": true,
  }
  await writeFile(
    join(profile, "user.js"),
    Object.entries(prefs)
      .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
      .join("\n"),
  )
  // --remote-allow-system-access: sin él, BiDi no deja evaluar código en las páginas de una extensión. Desde Firefox 160
  // (22 nov) hace falta además MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 («System access is required»).
  const { address, pid, stop } = await launch(
    firefox,
    [
      ...(wayland === undefined && display === undefined ? ["--headless"] : []),
      "--no-remote",
      "--profile",
      profile,
      "--remote-debugging-port=0",
      "--remote-allow-system-access",
    ],
    profile,
    /WebDriver BiDi listening on (ws:\/\/\S+)/,
    wayland,
    {
      MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
      ...(display === undefined ? {} : { DISPLAY: display, MOZ_ENABLE_WAYLAND: "0" }),
    },
  )
  try {
    const { close, command } = await connect(`${address}/session`)
    await command("session.new", { capabilities: {} })
    await command("webExtension.install", { extensionData: { path: extension, type: "path" } })
    // Al instalarse, la extensión abre su página (fondo.ts).
    let context
    for (let i = 0; i < 50 && context === undefined; i++) {
      const { contexts } = await command("browsingContext.getTree")
      context = contexts.find((each) => each.url.startsWith(`moz-extension://${UUID}/`))?.context
      if (context === undefined) await new Promise((resolve) => setTimeout(resolve, 200))
    }
    if (context === undefined) throw new Error("la extensión no abrió su página")
    const opened = new Set()
    // Devuelve valores de JavaScript, como Chrome con returnByValue: BiDi serializa los objetos a su manera.
    const evaluateIn = async (target, expression) => {
      const { exceptionDetails, result } = await command("script.evaluate", {
        awaitPromise: true,
        expression: `(async () => JSON.stringify(await (${expression})))()`,
        target: { context: target },
      })
      if (exceptionDetails) throw new Error(exceptionDetails.text)
      return result.value === undefined ? undefined : JSON.parse(result.value)
    }
    const evaluate = (expression) => evaluateIn(context, expression)
    return {
      pid,
      // BiDi no deja navegar a moz-extension://: la página navega sola (con otro canal, se recarga al cambiar el #).
      open: async (path) => {
        await evaluate(`(location.replace(${JSON.stringify(path)}), 0)`)
        await new Promise((resolve) => setTimeout(resolve, 1000))
      },
      evaluate,
      // Otra pestaña con una página de la extensión, para leerla (la abre la propia página: BiDi no navega a ellas).
      // inWindow: en su propia ventana, a la vista junto a la primera.
      openTab: async (path, { background = false, inWindow = false } = {}) => {
        const url = JSON.stringify(path)
        const id = await evaluate(
          inWindow
            ? `chrome.windows.create({ url: ${url} }).then((created) => created.tabs[0].id)`
            : `chrome.tabs.create({ active: ${!background}, url: ${url} }).then((tab) => tab.id)`,
        )
        let other
        for (let i = 0; i < 50 && other === undefined; i++) {
          const { contexts } = await command("browsingContext.getTree")
          other = contexts.find(
            (each) =>
              each.context !== context &&
              !opened.has(each.context) &&
              each.url.startsWith(`moz-extension://${UUID}/`),
          )?.context
          if (other === undefined) await new Promise((resolve) => setTimeout(resolve, 200))
        }
        if (other === undefined) throw new Error("no se abrió la otra pestaña")
        opened.add(other)
        return {
          close: () => evaluate(`chrome.tabs.remove(${id})`),
          show: () => evaluate(`chrome.tabs.update(${id}, { active: true }).then(() => 0)`),
          evaluate: (expression) => evaluateIn(other, expression),
        }
      },
      // Sin acciones de BiDi en las páginas de una extensión: texto y clics se simulan en la página.
      type: (text) =>
        evaluate(`(() => {
          const input = document.activeElement
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
          setter.call(input, input.value + ${JSON.stringify(text)})
          input.dispatchEvent(new Event("input", { bubbles: true }))
          return 0
        })()`),
      click: (selector, count = 1) =>
        evaluate(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)})
          for (let i = 0; i < ${count}; i++) element.click()
          if (${count} === 2) element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
          return 0
        })()`),
      // BiDi no admite acciones de teclado en las páginas de una extensión: la tecla se simula en la página. Recorre el
      // mismo camino de teclas a acciones (keyboard.ts), pero no es de confianza: no activa nada por sí sola.
      press: async (key) => {
        await evaluate(`(() => {
          const target = document.activeElement ?? document.body
          for (const type of ["keydown", "keyup"]) {
            target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key: ${JSON.stringify(key)} }))
          }
          return 0
        })()`)
      },
      close: async () => {
        await command("session.end").catch(() => undefined)
        close()
        await stop()
      },
    }
  } catch (error) {
    await stop()
    throw error
  }
}
