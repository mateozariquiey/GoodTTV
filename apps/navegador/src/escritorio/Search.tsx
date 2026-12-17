import {
  type Channel,
  channelSearchDetail,
  formatViewers,
  t,
  typedChannel,
  useChannelSearch,
  useSearchPreload,
} from "@goodttv/interfaz"
import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import { type KeyboardEvent, type RefObject, useEffect, useId, useRef, useState } from "react"
import { Avatar } from "./Avatar"

// Búsqueda siempre a mano (atajo /): al escribir, la lista de canales en el orden de relevancia de twitch.tv (sin
// cuenta, y con las erratas corregidas), con su foto y si están en directo; ↑ ↓ eligen, Enter abre el elegido (el
// primero, si aún no ha llegado la lista: en cuanto llega) y Esc cierra. Antes, Enter abría el canal con ese nombre
// exacto, y un nombre mal escrito llevaba a un canal que no era (22 oct). Ese atajo queda solo si Twitch no encuentra
// nada.
const MAX_RESULTS = 8
const SEARCH_DELAY_MS = 150

export const Search = ({
  inputRef,
  onOpen,
}: {
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly onOpen: (channel: Channel) => void
}) => {
  const [query, setQuery] = useState("")
  const [focused, setFocused] = useState(false)
  const [active, setActive] = useState(0)
  const id = useId()
  const text = query.trim()
  // Los canales que encuentra Twitch para lo escrito (useChannelSearch, común con Android y la TV); con otra consulta,
  // el elegido vuelve a ser el primero.
  const { flush, results } = useChannelSearch(text, { delayMs: SEARCH_DELAY_MS, remember: true })
  // biome-ignore lint/correctness/useExhaustiveDependencies: con otra consulta.
  useEffect(() => setActive(0), [text])
  // Enter antes de que llegue la lista: se abre el primero en cuanto llega, si sigue siendo la misma búsqueda.
  const pendingEnter = useRef<string | null>(null)

  const found = results.kind === "ready" ? results.channels : []
  // Si Twitch no encuentra nada (o falla), abrir el canal con ese nombre tal cual.
  const exact: Channel | undefined =
    (results.kind === "ready" && found.length === 0) || results.kind === "error"
      ? typedChannel(text)
      : undefined
  const options = exact === undefined ? found.slice(0, MAX_RESULTS) : [exact]
  const open = focused && text !== ""
  const selected = Math.min(active, Math.max(0, options.length - 1))
  useSearchPreload(open ? options[selected] : undefined)

  const choose = (channel: Channel | undefined): void => {
    if (channel === undefined) return
    pendingEnter.current = null
    onOpen(channel)
    setQuery("")
    inputRef.current?.blur()
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: solo cuando llega la lista.
  useEffect(() => {
    if (results.kind !== "ready" && results.kind !== "error") return
    if (pendingEnter.current === results.text) choose(options[0])
  }, [results])

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const step = event.key === "ArrowDown" ? 1 : -1
      setActive((index) =>
        options.length === 0 ? 0 : (index + step + options.length) % options.length,
      )
    } else if (event.key === "Enter") {
      event.preventDefault()
      if (results.kind === "loading") {
        pendingEnter.current = text
        flush()
      } else choose(options[selected])
    } else if (event.key === "Escape") {
      // Esc solo cierra la búsqueda: que no salga además del canal.
      event.preventDefault()
      pendingEnter.current = null
      setQuery("")
      inputRef.current?.blur()
    }
  }

  return (
    <div className="search">
      <label className="search__field">
        <MagnifyingGlassIcon aria-hidden="true" />
        <input
          aria-activedescendant={open && options.length > 0 ? `${id}-${selected}` : undefined}
          aria-autocomplete="list"
          aria-controls={`${id}-list`}
          aria-expanded={open}
          aria-label={t("Buscar canal")}
          autoComplete="off"
          onBlur={() => {
            pendingEnter.current = null
            setFocused(false)
          }}
          onChange={(event) => {
            // Un Enter pendiente era para lo que había escrito: si cambia, ya no vale (aunque vuelva a lo mismo).
            pendingEnter.current = null
            setQuery(event.currentTarget.value)
          }}
          onFocus={() => setFocused(true)}
          onKeyDown={onKeyDown}
          placeholder={t("Buscar canal")}
          ref={inputRef}
          role="combobox"
          spellCheck={false}
          type="search"
          value={query}
        />
        <kbd>/</kbd>
      </label>
      {open ? (
        <div className="search__popup">
          <div aria-label={t("Canales")} className="search__list" id={`${id}-list`} role="listbox">
            {options.map((channel, index) => (
              <div
                aria-selected={index === selected}
                data-live-login={channel.live ? channel.login : undefined}
                className={`search__option${index === selected ? " search__option--active" : ""}`}
                id={`${id}-${index}`}
                key={channel.login}
                // Antes que el blur del campo, que cerraría la lista.
                onMouseDown={(event) => {
                  if (event.button !== 0) return
                  event.preventDefault()
                  choose(channel)
                }}
                onMouseEnter={() => setActive(index)}
                role="option"
                tabIndex={-1}
              >
                {channel === exact ? (
                  <span className="search__exact">
                    {t("Abrir el canal")} <b>{text}</b>
                  </span>
                ) : (
                  <>
                    <Avatar name={channel.displayName} url={channel.profileImageUrl} />
                    <span className="search__text">
                      <b className="search__name">{channel.displayName}</b>
                      <span className="search__detail">{channelSearchDetail(channel)}</span>
                    </span>
                    {channel.live ? (
                      <span className="live-count">
                        <i aria-hidden="true" />
                        {channel.viewerCount === undefined
                          ? t("En directo")
                          : formatViewers(channel.viewerCount)}
                      </span>
                    ) : null}
                  </>
                )}
              </div>
            ))}
          </div>
          {results.kind === "loading" ? <p className="search__note">{t("Buscando…")}</p> : null}
          {results.kind === "ready" && found.length === 0 ? (
            <p className="search__note">{t("Twitch no encuentra ningún canal así.")}</p>
          ) : null}
          {results.kind === "error" ? (
            <p className="search__note">{t("No se pudo buscar. Inténtalo otra vez.")}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
