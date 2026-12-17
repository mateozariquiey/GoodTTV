import { type HomeChannels, t, usePinSection, usePins } from "@goodttv/interfaz"
import { CaretDownIcon, CaretRightIcon, PushPinIcon } from "@phosphor-icons/react"
import type { ReactNode } from "react"
import { Avatar } from "./Avatar"

export type PinList = Pick<HomeChannels, "pinned" | "pinsStatus">

export const PinButton = ({ login }: { readonly login: string }) => {
  const { logins, setPinned } = usePins()
  const pinned = logins.includes(login)
  const label = pinned ? t("Desfijar canal") : t("Fijar canal")
  return (
    <button
      aria-label={label}
      className="icon-button icon-button--toggle"
      aria-pressed={pinned}
      onClick={() => setPinned(login, !pinned)}
      title={label}
      type="button"
    >
      <PushPinIcon aria-hidden="true" weight={pinned ? "fill" : "regular"} />
    </button>
  )
}

// Inicio y la columna comparten el pliegue. Si nadie emite, se cierra sin cambiar la elección.
export const Pins = ({
  children,
  pins: { pinned, pinsStatus },
}: {
  readonly children: ReactNode
  readonly pins: PinList
}) => {
  const { expanded, hasPins, status, toggleCollapsed } = usePinSection(pinned, pinsStatus)
  if (!hasPins) return null
  const count = pinned.length
  const title = [t("Fijados"), status, ...pinned.map((channel) => channel.displayName)].join(", ")
  const Caret = expanded ? CaretDownIcon : CaretRightIcon
  return (
    <section className="pins">
      <h2 className="pins__title">
        <button
          aria-expanded={expanded}
          aria-label={title}
          className="pins__toggle"
          disabled={count === 0}
          onClick={toggleCollapsed}
          title={title}
          type="button"
        >
          <PushPinIcon aria-hidden="true" />
          <span className="pins__label">{t("Fijados")}</span>
          <span className="pins__status">{status}</span>
          <span className="pins__compact">
            {pinsStatus === "error" ? "!" : pinsStatus === "loading" ? "…" : count}
          </span>
          {expanded || count === 0 ? null : (
            <span className="pins__avatars">
              {pinned.slice(0, 3).map((channel) => (
                <Avatar
                  key={channel.login}
                  size={24}
                  name={channel.displayName}
                  url={channel.profileImageUrl}
                />
              ))}
            </span>
          )}
          {count > 0 ? <Caret aria-hidden="true" className="pins__caret" /> : null}
        </button>
      </h2>
      {expanded ? children : null}
    </section>
  )
}
