import {
  syncCodeHint,
  syncedAtText,
  syncIntro,
  syncJoinFailure,
  syncPrivacy,
  t,
  tMensaje,
  useSync,
} from "@goodttv/interfaz"
import { CopyIcon } from "@phosphor-icons/react"
import { useState } from "react"
import { android } from "../api"

// La sincronización con los otros dispositivos de la persona (D57), en «Cuenta y ajustes»: desactivada hasta que la
// activa aquí, con un código nuevo, o se une con el de otro dispositivo (el de la extensión, por ejemplo). El código no
// se enseña hasta que se pide: quien lo ve puede leer lo sincronizado.
export const Sincronizacion = () => {
  const sync = useSync()
  const [code, setCode] = useState("")
  const [failure, setFailure] = useState<string>()
  const [shown, setShown] = useState(false)
  if (sync === undefined) return null
  const { busy, status } = sync
  const join = (): void => {
    setFailure(undefined)
    void sync.join(code).then((reason) => {
      if (reason === undefined) setCode("")
      else setFailure(syncJoinFailure(reason))
    })
  }
  return (
    <section className="grupo">
      <h2 className="grupo__titulo">{t("Sincronización")}</h2>
      {status === undefined ? (
        <p className="nota">{t("Cargando…")}</p>
      ) : status.kind === "off" ? (
        <>
          <p className="ajuste__pista">{syncIntro()}</p>
          <button
            className="boton boton--principal boton--ancho"
            disabled={busy}
            onClick={() => {
              setShown(true)
              void sync.enable()
            }}
            type="button"
          >
            {t("Activar")}
          </button>
          <form
            className="sincro__unirse"
            onSubmit={(event) => {
              event.preventDefault()
              join()
            }}
          >
            <label className="ajuste__pista" htmlFor="sincro-codigo">
              {t("Ya está activada en otro")}
            </label>
            <input
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              className="sincro__codigo sincro__codigo--campo"
              id="sincro-codigo"
              onChange={(event) => setCode(event.target.value)}
              placeholder={t("Su código")}
              spellCheck={false}
              value={code}
            />
            <button
              className="boton boton--ancho"
              disabled={busy || code.trim() === ""}
              type="submit"
            >
              {t("Unirse")}
            </button>
          </form>
          {failure === undefined ? null : (
            <p className="ajuste__alerta" role="alert">
              {failure}
            </p>
          )}
        </>
      ) : (
        <>
          <p className="ajuste__pista">
            {t("Activada.")} {syncedAtText(status.syncedAt)}
          </p>
          {status.problem === null ? null : (
            <p className="ajuste__alerta" role="alert">
              {tMensaje(status.problem)}
            </p>
          )}
          {shown ? (
            <>
              <p className="ajuste__pista">{t("Código para tus otros dispositivos")}</p>
              <p className="sincro__codigo">{status.code}</p>
              <p className="ajuste__pista">{syncCodeHint()}</p>
            </>
          ) : null}
          <div className="botones">
            {shown ? (
              <button className="boton" onClick={() => android.copiar(status.code)} type="button">
                <CopyIcon aria-hidden="true" size={20} /> {t("Copiar el código")}
              </button>
            ) : (
              <button className="boton" onClick={() => setShown(true)} type="button">
                {t("Ver el código")}
              </button>
            )}
            <button className="boton" disabled={busy} onClick={() => void sync.now()} type="button">
              {t("Sincronizar ahora")}
            </button>
            <button
              className="boton"
              disabled={busy}
              onClick={() => {
                setShown(false)
                void sync.disable()
              }}
              type="button"
            >
              {t("Dejar de sincronizar")}
            </button>
          </div>
        </>
      )}
      <p className="ajuste__pista">{syncPrivacy()}</p>
    </section>
  )
}
