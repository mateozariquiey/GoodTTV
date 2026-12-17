import { type Channel, type FollowedOrder, formatViewers, idiomaActual, t } from "@goodttv/interfaz"
import { ArrowsDownUpIcon, CheckIcon, PlusIcon, SidebarSimpleIcon } from "@phosphor-icons/react"
import { type Ref, useCallback, useEffect, useRef, useState } from "react"
import { Avatar } from "./Avatar"
import { type PinList, Pins } from "./Pins"
import { routeHash } from "./routes"

// Tus seguidos en directo, siempre a mano para cambiar de canal. Plegada, solo avatares (el nombre, al pasar el
// ratón). El canal que ves, en blanco: la marca de selección de GoodTTV. Se ordenan por espectadores o, como el
// «Recomendado para ti» de Twitch, primero los que más ves (watch-time.ts).
// Cada fila, en dos líneas (D47): el nombre entero y, debajo, la categoría con los espectadores a la derecha. La
// cifra va abreviada («262K», «9,9 mil») para dejarle sitio a la categoría, y la exacta, al pasar el ratón.
const orders = (): readonly (readonly [FollowedOrder, string, string])[] => [
  ["recomendado", t("Recomendado para ti"), t("Primero los que más ves en GoodTTV")],
  ["espectadores", t("Espectadores"), t("De más a menos espectadores")],
]

const viewers: Partial<Record<ReturnType<typeof idiomaActual>, Intl.NumberFormat>> = {}
const compact = (): Intl.NumberFormat => {
  const language = idiomaActual()
  viewers[language] ??= new Intl.NumberFormat(language, { notation: "compact" })
  return viewers[language]
}

export const Sidebar = ({
  channels,
  collapsed,
  current,
  failed,
  loading,
  onAdd,
  onCollapse,
  onOpen,
  onOrder,
  order,
  pins,
  placeholders,
  ref,
  signedIn,
}: {
  readonly channels: readonly Channel[]
  readonly collapsed: boolean
  readonly current: string | undefined
  readonly failed: boolean
  readonly loading: boolean
  readonly onAdd?: ((channel: Channel) => void) | undefined // con la cuadrícula activada (EXT-6)
  readonly onCollapse: () => void
  readonly onOpen: (channel: Channel) => void
  readonly onOrder: (order: FollowedOrder) => void
  readonly order: FollowedOrder
  readonly pins: PinList
  readonly placeholders: number // los huecos que pintar mientras carga: los que había la última vez
  readonly ref: Ref<HTMLElement>
  readonly signedIn: boolean
}) => (
  <aside aria-label={t("Siguiendo")} className="sidebar" ref={ref}>
    <Pins pins={pins}>
      <ChannelList channels={pins.pinned} current={current} onOpen={onOpen} onAdd={onAdd} />
    </Pins>
    <div className="sidebar__head">
      <h2 className="sidebar__title">{t("Siguiendo")}</h2>
      {signedIn && !collapsed ? <OrderMenu onOrder={onOrder} order={order} /> : null}
      <button
        aria-expanded={!collapsed}
        aria-label={collapsed ? t("Desplegar la columna") : t("Plegar la columna")}
        className="icon-button icon-button--small"
        onClick={onCollapse}
        title={collapsed ? t("Desplegar la columna") : t("Plegar la columna")}
        type="button"
      >
        <SidebarSimpleIcon aria-hidden="true" />
      </button>
    </div>
    {loading && channels.length === 0 && placeholders > 0 ? (
      <ul aria-busy="true" className="sidebar__list">
        {Array.from({ length: placeholders }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: huecos iguales, sin nada propio
          <li aria-hidden="true" className="sidebar__channel placeholder" key={index}>
            <span className="avatar" />
            <span className="sidebar__text">
              <b className="sidebar__name">&nbsp;</b>
              <span className="sidebar__category">&nbsp;</span>
            </span>
          </li>
        ))}
      </ul>
    ) : loading && channels.length === 0 ? (
      <p className="sidebar__note">{t("Cargando…")}</p>
    ) : failed && channels.length === 0 ? (
      <p className="sidebar__note">{t("No se pudo cargar.")}</p>
    ) : !signedIn ? (
      <p className="sidebar__note">
        <a href={routeHash({ view: "settings" })}>{t("Vincula tu cuenta")}</a>{" "}
        {t("para ver aquí a quién sigues.")}
      </p>
    ) : channels.length === 0 ? (
      pins.pinned.length === 0 ? (
        <p className="sidebar__note">{t("Ninguno de tus seguidos está en directo.")}</p>
      ) : null
    ) : (
      <ChannelList channels={channels} current={current} onOpen={onOpen} onAdd={onAdd} />
    )}
  </aside>
)

const ChannelList = ({
  channels,
  current,
  onOpen,
  onAdd,
}: {
  readonly channels: readonly Channel[]
  readonly current: string | undefined
  readonly onOpen: (channel: Channel) => void
  readonly onAdd: ((channel: Channel) => void) | undefined
}) => (
  <ul className="sidebar__list">
    {channels.map((channel) => (
      <li key={channel.login}>
        <a
          aria-current={channel.login === current ? "page" : undefined}
          className="sidebar__channel"
          data-live-login={channel.live ? channel.login : undefined}
          href={routeHash({ login: channel.login, view: "channel" })}
          onClick={(event) => {
            event.preventDefault()
            onOpen(channel)
          }}
          title={[
            channel.displayName,
            channel.category,
            channel.viewerCount === undefined
              ? undefined
              : t("{n} espectadores", { n: formatViewers(channel.viewerCount) }),
          ]
            .filter((part) => part !== undefined && part !== "")
            .join(", ")}
        >
          <Avatar name={channel.displayName} url={channel.profileImageUrl} />
          <span className="sidebar__text">
            <b className="sidebar__name">{channel.displayName}</b>
            <span className="sidebar__line">
              <span className="sidebar__category">{channel.category}</span>
              <span className="live-count">
                <i aria-hidden="true" />
                {channel.viewerCount === undefined ? "" : compact().format(channel.viewerCount)}
              </span>
            </span>
          </span>
        </a>
        {onAdd === undefined ? null : (
          <button
            aria-label={`${t("Añadir a la cuadrícula")}: ${channel.displayName}`}
            className="sidebar__add"
            onClick={() => onAdd(channel)}
            title={t("Añadir a la cuadrícula")}
            type="button"
          >
            <PlusIcon />
          </button>
        )}
      </li>
    ))}
  </ul>
)

// El orden de la columna, en un menú como el de Twitch. Se cierra al elegir, con Esc o con un clic fuera.
const OrderMenu = ({
  onOrder,
  order,
}: {
  readonly onOrder: (order: FollowedOrder) => void
  readonly order: FollowedOrder
}) => {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  // Al cerrarse con el foco dentro (Esc, o elegir con el teclado), vuelve al botón: el elegido desaparece con el menú.
  const close = useCallback((): void => {
    if (menu.current?.contains(document.activeElement)) trigger.current?.focus()
    setOpen(false)
  }, [])
  useEffect(() => {
    if (!open) return undefined
    const onPointer = (event: PointerEvent): void => {
      if (!(event.target instanceof Element) || event.target.closest(".order") === null)
        setOpen(false)
    }
    // Esc solo cierra el menú (en la captura, antes que el Esc general de la ventana).
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return
      event.preventDefault()
      close()
    }
    addEventListener("pointerdown", onPointer, { capture: true })
    addEventListener("keydown", onKey, { capture: true })
    return () => {
      removeEventListener("pointerdown", onPointer, { capture: true })
      removeEventListener("keydown", onKey, { capture: true })
    }
  }, [close, open])
  return (
    <div className="order">
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("Ordenar")}
        className="icon-button icon-button--small"
        onClick={() => setOpen((value) => !value)}
        ref={trigger}
        title={t("Ordenar")}
        type="button"
      >
        <ArrowsDownUpIcon aria-hidden="true" />
      </button>
      {open ? (
        <div className="order__menu" ref={menu} role="menu">
          <p className="order__title">{t("Ordenar por")}</p>
          {orders().map(([value, label, hint]) => (
            <button
              aria-checked={value === order}
              className="order__option"
              key={value}
              onClick={() => {
                onOrder(value)
                close()
              }}
              role="menuitemradio"
              title={hint}
              type="button"
            >
              <span>{label}</span>
              {value === order ? <CheckIcon aria-hidden="true" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
