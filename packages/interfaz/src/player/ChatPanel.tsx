import type { ChatEmote, ChatMessage, ChatToken } from "@goodttv/contratos"
import { memo, useRef } from "react"
import { t, useIdioma } from "../idioma"
import { loadVisibleImage } from "../stream-preload"
import { constrainedConnection, networkInfo } from "./prewarm"
import type { ChatState, ChatView } from "./useChat"
import { useChatAtBottom } from "./useChatAtBottom"

export const CHAT_STATUS_TEXT: Record<ChatState["status"], string | undefined> = {
  connected: undefined,
  get connecting() {
    return t("Conectando con el chat…")
  },
  get error() {
    return t("No se pudo conectar con el chat. Se reintentará al cambiar de canal.")
  },
  get "missing-scope"() {
    return t("Vuelve a vincular la cuenta en Ajustes para leer el chat.")
  },
  get off() {
    return t("Vincula tu cuenta en Ajustes para leer el chat.")
  },
  get reconnecting() {
    return t("Reconectando con el chat…")
  },
  get unauthenticated() {
    return t("Vincula tu cuenta en Ajustes para leer el chat.")
  },
}

// Al abrir una grabación pueden entrar de golpe decenas de imágenes del historial.
// En redes lentas se piden solo las que se ven. El directo sigue recibiéndolas al instante.
const imageSource = (url: string, defer: boolean) =>
  defer ? { "data-src": url, ref: loadVisibleImage } : { src: url }

const EmoteImage = ({
  emote,
  defer,
  overlay = false,
}: {
  readonly emote: ChatEmote
  readonly defer: boolean
  readonly overlay?: boolean
}) => {
  // En conexiones de alrededor de 1 Mb/s, pedir el tamaño 1x de Twitch para el chat.
  const small = defer && emote.provider === "twitch" && (networkInfo()?.downlink ?? Infinity) < 1.25
  const url = small ? emote.url.replace(/\/2\.0$/, "/1.0") : emote.url
  return (
    // data-*: lo que enseña la extensión al pasar el ratón por encima (su nombre y de dónde es).
    <img
      alt={overlay ? "" : emote.name}
      className={overlay ? "emote__overlay" : "emote__image"}
      key={url}
      data-name={emote.name}
      data-provider={emote.provider}
      decoding="async"
      draggable={false}
      {...imageSource(url, defer)}
      style={
        emote.width !== undefined && emote.height !== undefined
          ? { aspectRatio: `${emote.width} / ${emote.height}` }
          : defer
            ? { aspectRatio: "auto 1" }
            : undefined
      }
    />
  )
}

const Token = ({ token, defer }: { readonly token: ChatToken; readonly defer: boolean }) => {
  if (token.kind === "text") return <>{token.text}</>
  if (token.kind === "mention") return <span className="mention">{token.text}</span>
  return (
    <span className="emote">
      <EmoteImage defer={defer} emote={token.emote} />
      {token.overlays.map((overlay, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: overlays are fixed per message.
        <EmoteImage defer={defer} emote={overlay} key={index} overlay />
      ))}
    </span>
  )
}

// Memoizado: cada lote del chat (cada 100 ms) solo pinta los mensajes nuevos, no los 150 de la lista.
export const Message = memo(
  ({ message, replay = false }: { readonly message: ChatMessage; readonly replay?: boolean }) => {
    useIdioma() // con memo, el idioma no le llega desde arriba
    const defer = replay && constrainedConnection()
    return (
      <li className={`message${message.action ? " message--action" : ""}`}>
        {message.replyTo === undefined ? null : (
          <span className="message__reply">{t("↪ a @{nombre}", { nombre: message.replyTo })}</span>
        )}
        {message.badges.map((badge) => (
          <img
            alt={badge.title}
            className="badge"
            key={badge.url}
            {...imageSource(badge.url, defer)}
            title={badge.title}
          />
        ))}
        <span className="message__name" style={{ color: message.color }}>
          {message.displayName}
        </span>
        {message.action ? " " : ": "}
        <span
          className="message__text"
          style={message.action ? { color: message.color } : undefined}
        >
          {message.tokens.map((token, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: tokens are an immutable sequence.
            <Token defer={defer} key={index} token={token} />
          ))}
        </span>
      </li>
    )
  },
)

// Read-only chat beside the video. Never over it: Twitch requires the player unobscured.
export const ChatPanel = ({
  chat,
  scale,
}: {
  readonly chat: ChatView
  readonly scale: "normal" | "large"
}) => {
  const list = useRef<HTMLOListElement>(null)
  useChatAtBottom(list, chat.messages)
  // With the own player, chat waits for the picture (D11): say so, above all while nothing has appeared yet.
  const { delay } = chat
  const waiting = chat.status === "connected" && chat.messages.length === 0
  const status =
    CHAT_STATUS_TEXT[chat.status] ??
    (waiting && delay === null ? t("Sincronizando el chat con la imagen…") : undefined) ??
    (waiting && delay !== null && delay >= 5
      ? t(
          "El chat va a la par de la imagen: cada mensaje aparece unos {delay} s después de llegar.",
          {
            delay,
          },
        )
      : undefined)
  return (
    <aside aria-label="Chat" className={`chat chat--${scale}`}>
      <header className="chat__header">
        <h2>Chat</h2>
        <span className="chat__providers">7TV · BTTV · FFZ</span>
      </header>
      {status === undefined ? null : <p className="chat__status">{status}</p>}
      <ol aria-live="off" className="chat__messages" ref={list}>
        {chat.messages.map((message) => (
          <Message key={message.id} message={message} />
        ))}
      </ol>
      <footer className="chat__footer">
        {chat.status === "connected" && delay !== null && delay >= 1
          ? t("Solo lectura · a la par de la imagen (−{delay} s)", { delay })
          : t("Solo lectura")}
      </footer>
    </aside>
  )
}
