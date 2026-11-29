import type { AppStatus, Preferences, PreferencesPatch } from "@goodttv/contratos"
import {
  type AuthState,
  elegirIdioma,
  idiomaElegido,
  LATENCY_MODES,
  LATENCY_ORDER,
  syncCodeHint,
  syncedAtText,
  syncIntro,
  syncJoinFailure,
  syncPrivacy,
  t,
  tMensaje,
  useSync,
} from "@goodttv/interfaz"
import { QRCodeSVG } from "qrcode.react"
import { type ReactNode, useState } from "react"
import { Avatar } from "./Avatar"
import { gridEnabled, setGridEnabled } from "./cuadricula"
import { RetryButton } from "./RetryButton"

type Account = {
  readonly auth: AuthState | undefined
  readonly begin: () => Promise<void>
  readonly busy: boolean
  readonly logout: () => Promise<void>
  readonly reload: () => Promise<void>
}

// Un grupo de opciones con su nombre, en vez de los botones grandes de la TV: radios con aspecto de segmentos
// (las flechas cambian de opción) y un interruptor.
const Segmented = <Value extends string>({
  label,
  name,
  onChange,
  options,
  value,
}: {
  readonly label: string
  readonly name: string
  readonly onChange: (value: Value) => void
  readonly options: readonly { readonly label: string; readonly value: Value }[]
  readonly value: Value
}) => (
  <fieldset className="segmented">
    <legend className="visually-hidden">{label}</legend>
    {options.map((option) => (
      <label key={option.value}>
        <input
          checked={option.value === value}
          name={name}
          onChange={() => onChange(option.value)}
          type="radio"
          value={option.value}
        />
        <span className="segmented__option">{option.label}</span>
      </label>
    ))}
  </fieldset>
)

const Row = ({ children, label }: { readonly children: ReactNode; readonly label: ReactNode }) => (
  <div className="setting">
    <span className="setting__label">{label}</span>
    {children}
  </div>
)

const minutesLeft = (expiresAt: string): number =>
  Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 60_000))

const AccountGroup = ({
  account,
  status,
}: {
  readonly account: Account
  readonly status: AppStatus | undefined
}) => {
  const { auth } = account
  if (auth === undefined) return <p className="page__note">{t("Comprobando la cuenta…")}</p>
  if (auth.kind === "unreachable") {
    return (
      <>
        <p className="setting__warning" role="alert">
          {t("No se pudo comprobar la cuenta ({error}).", { error: tMensaje(auth.message) })}
        </p>
        <Row
          label={t("La sesión no se ha cerrado: se vuelve a comprobar sola al volver la conexión.")}
        >
          {/* Sin red también se puede cerrar: se borra aquí, aunque Twitch no se entere. */}
          <span className="setting__actions">
            <RetryButton onRetry={account.reload} />
            <button
              className="button"
              disabled={account.busy}
              onClick={() => void account.logout()}
              type="button"
            >
              {t("Cerrar sesión")}
            </button>
          </span>
        </Row>
      </>
    )
  }
  if (auth.kind === "authenticated") {
    return (
      <>
        <Row
          label={
            <>
              <Avatar
                className="avatar avatar--small"
                name={auth.displayName}
                url={auth.profileImageUrl}
              />
              <span>
                {t("Conectado como")} <b>{auth.displayName}</b>
              </span>
            </>
          }
        >
          <button
            className="button"
            disabled={account.busy}
            onClick={() => void account.logout()}
            type="button"
          >
            {t("Cerrar sesión")}
          </button>
        </Row>
        {status?.secureStorage === false ? (
          <p className="setting__warning">
            {t(
              "La sesión se guarda sin cifrar en el perfil del navegador: quien pueda leer tus archivos podría copiarla.",
            )}
          </p>
        ) : null}
      </>
    )
  }
  if (auth.kind === "authorizing") {
    const { challenge } = auth
    return (
      <div className="link-code">
        <span className="link-code__qr">
          <QRCodeSVG
            bgColor="#ffffff"
            fgColor="#0b0b0d"
            level="M"
            marginSize={2}
            size={132}
            value={challenge.verificationUri}
          />
        </span>
        <div>
          <p>{t("Abre twitch.tv/activate (o escanea el código con el móvil) y escribe:")}</p>
          <p className="link-code__code">
            <span aria-hidden="true">{challenge.userCode}</span>
            <span className="visually-hidden">
              {t("Código")} {challenge.userCode.split("").join(" ")}
            </span>
          </p>
          <p className="page__note">
            {t("Caduca en {n} min.", { n: minutesLeft(challenge.expiresAt) })}
          </p>
          <span className="link-code__actions">
            <a
              className="button button--primary"
              href={challenge.verificationUri}
              rel="noreferrer"
              target="_blank"
            >
              {t("Abrir twitch.tv/activate")}
            </a>
            <button className="button" onClick={() => void account.logout()} type="button">
              {t("Cancelar")}
            </button>
          </span>
        </div>
      </div>
    )
  }
  return (
    <>
      {auth.kind === "error" ? (
        <p className="setting__warning" role="alert">
          {t("No se pudo vincular la cuenta ({error}).", { error: tMensaje(auth.message) })}
        </p>
      ) : null}
      <Row
        label={t(
          "Vincula tu cuenta para ver a quién sigues y leer el chat. Solo se piden permisos de lectura.",
        )}
      >
        <button
          className="button button--primary"
          disabled={account.busy}
          onClick={() => void account.begin()}
          type="button"
        >
          {t("Vincular cuenta")}
        </button>
      </Row>
    </>
  )
}

const shortcuts = (): readonly (readonly [readonly string[], string])[] => [
  [[t("Espacio")], t("Pausa y reanuda")],
  [["←", "→"], t("Retrocede o avanza 10 s")],
  [[t("Fin")], t("Vuelve al directo, si has retrocedido")],
  [["M"], t("Silencio")],
  [["T"], t("Modo teatro: el vídeo y el chat ocupan la ventana")],
  [["F"], t("Pantalla completa: solo el vídeo")],
  [["C"], t("Muestra u oculta el chat")],
  [["↑", "↓"], t("Canal anterior y siguiente de la lista")],
  [["/"], t("Buscar")],
  [["Esc"], t("Volver")],
]

// La cuadrícula de canales (EXT-6): en pruebas, y solo en este navegador.
const GridSwitch = () => {
  const [on, setOn] = useState(() => gridEnabled())
  return (
    <>
      <Row label={t("Cuadrícula de canales (en pruebas)")}>
        <button
          aria-checked={on}
          aria-label={t("Cuadrícula de canales (en pruebas)")}
          className="switch"
          onClick={() => {
            setGridEnabled(!on)
            setOn(!on)
          }}
          role="switch"
          type="button"
        />
      </Row>
      <p className="setting__hint">
        {t(
          "Hasta 4 canales en una pestaña, con un + en la columna y un botón en el canal. Suena el que eliges, y su chat es el que se ve.",
        )}
      </p>
    </>
  )
}

// La sincronización con los otros dispositivos de la persona (D57): desactivada hasta que la activa aquí, con un código
// nuevo, o se une con el de otro dispositivo. El código no se enseña hasta que se pide: quien lo ve puede leer lo
// sincronizado.
const SyncGroup = () => {
  const sync = useSync()
  const [code, setCode] = useState("")
  const [failure, setFailure] = useState<string>()
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState(false)
  if (sync === undefined) return null
  const { busy, status } = sync
  const join = (): void => {
    setFailure(undefined)
    void sync.join(code).then((reason) => {
      if (reason === undefined) setCode("")
      else setFailure(syncJoinFailure(reason))
    })
  }
  const copy = (text: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => undefined,
    )
  }
  return (
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Sincronización")}</h2>
      {status === undefined ? (
        <p className="page__note">{t("Cargando…")}</p>
      ) : status.kind === "off" ? (
        <div>
          <p className="setting__hint setting__hint--lead">{syncIntro()}</p>
          <Row label={t("Empezar en este dispositivo")}>
            <button
              className="button button--primary"
              disabled={busy}
              onClick={() => {
                setShown(true)
                setFailure(undefined)
                // Sin activarse: Firefox no ha dado su permiso.
                void sync.enable().then((on) => {
                  if (!on) setFailure(syncJoinFailure("permiso"))
                })
              }}
              type="button"
            >
              {t("Activar")}
            </button>
          </Row>
          <form
            className="setting"
            onSubmit={(event) => {
              event.preventDefault()
              join()
            }}
          >
            <label className="setting__label" htmlFor="sync-code">
              {t("Ya está activada en otro")}
            </label>
            <span className="setting__actions">
              <input
                autoCapitalize="characters"
                autoComplete="off"
                className="sync-code sync-code--input"
                id="sync-code"
                onChange={(event) => setCode(event.target.value)}
                placeholder={t("Su código")}
                spellCheck={false}
                value={code}
              />
              <button className="button" disabled={busy || code.trim() === ""} type="submit">
                {t("Unirse")}
              </button>
            </span>
          </form>
          {failure === undefined ? null : (
            <p className="setting__warning" role="alert">
              {failure}
            </p>
          )}
        </div>
      ) : (
        <div>
          <Row
            label={
              <span>
                {t("Activada.")} {syncedAtText(status.syncedAt)}
              </span>
            }
          >
            <span className="setting__actions">
              <button
                className="button"
                disabled={busy}
                onClick={() => void sync.now()}
                type="button"
              >
                {t("Sincronizar ahora")}
              </button>
              <button
                className="button"
                disabled={busy}
                onClick={() => {
                  setShown(false)
                  void sync.disable()
                }}
                type="button"
              >
                {t("Dejar de sincronizar")}
              </button>
            </span>
          </Row>
          {status.problem === null ? null : (
            <p className="setting__warning" role="alert">
              {tMensaje(status.problem)}
            </p>
          )}
          <Row label={t("Código para tus otros dispositivos")}>
            {shown ? (
              <span className="setting__actions">
                <code className="sync-code">{status.code}</code>
                <button className="button" onClick={() => copy(status.code)} type="button">
                  {copied ? t("Copiado") : t("Copiar")}
                </button>
              </span>
            ) : (
              <button className="button" onClick={() => setShown(true)} type="button">
                {t("Ver el código")}
              </button>
            )}
          </Row>
          <p className="setting__hint">{syncCodeHint()}</p>
        </div>
      )}
      <p className="setting__hint">{syncPrivacy()}</p>
    </section>
  )
}

export const SettingsView = ({
  account,
  onPreferences,
  preferences,
  status,
}: {
  readonly account: Account
  readonly onPreferences: (patch: PreferencesPatch) => void
  readonly preferences: Preferences
  readonly status: AppStatus | undefined
}) => (
  <div className="page page--narrow">
    <h1 className="page__title">{t("Ajustes")}</h1>
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Cuenta")}</h2>
      <AccountGroup account={account} status={status} />
    </section>
    <SyncGroup />
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Idioma")}</h2>
      <Row label={t("Idioma de la interfaz")}>
        <Segmented
          label={t("Idioma")}
          name="idioma"
          onChange={elegirIdioma}
          options={[
            { label: t("Sistema"), value: "sistema" },
            { label: "Español", value: "es" },
            { label: "English", value: "en" },
          ]}
          value={idiomaElegido()}
        />
      </Row>
    </section>
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Reproducción")}</h2>
      <Row label={t("Retraso del directo")}>
        <Segmented
          label={t("Retraso del directo")}
          name="latencia"
          onChange={(latencyMode) => onPreferences({ latencyMode })}
          options={LATENCY_ORDER.map((mode) => ({ label: LATENCY_MODES[mode].label, value: mode }))}
          value={preferences.latencyMode}
        />
      </Row>
      <p className="setting__hint">{LATENCY_MODES[preferences.latencyMode].hint}</p>
      <GridSwitch />
    </section>
    <section className="settings-group">
      <h2 className="settings-group__title">Chat</h2>
      <Row label={t("Mostrar el chat al abrir un canal")}>
        <button
          aria-checked={preferences.chatVisible}
          aria-label={t("Mostrar el chat al abrir un canal")}
          className="switch"
          onClick={() => onPreferences({ chatVisible: !preferences.chatVisible })}
          role="switch"
          type="button"
        />
      </Row>
      <Row label={t("Tamaño del texto")}>
        <Segmented
          label={t("Tamaño del texto del chat")}
          name="tamano-chat"
          onChange={(chatScale) => onPreferences({ chatScale })}
          options={[
            { label: "Normal", value: "normal" as const },
            { label: t("Grande"), value: "large" as const },
          ]}
          value={preferences.chatScale}
        />
      </Row>
    </section>
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Atajos de teclado")}</h2>
      <dl className="shortcuts">
        {shortcuts().map(([keys, action]) => (
          <div key={action}>
            <dt>
              {keys.map((key) => (
                <kbd key={key}>{key}</kbd>
              ))}
            </dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl>
    </section>
    <section className="settings-group">
      <h2 className="settings-group__title">{t("Acerca de")}</h2>
      <p className="setting__hint">
        GoodTTV {status?.version ?? "…"}
        {t(
          ". Basado en VacuumStream de Eliott Bouhana (licencia MIT). No está afiliado a Twitch. La reproducción usa un reproductor propio sin anuncios.",
        )}
      </p>
    </section>
  </div>
)
