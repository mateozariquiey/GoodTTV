import { useEffect, useState } from "react"
import { t } from "./idioma"
import { PIN_SAVE_FAILED } from "./pins"

// También puede fallar al recibir los fijados de otro dispositivo, fuera de la ficha.
export const PinSaveNotice = () => {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const warn = () => {
      clearTimeout(timer)
      setShown(true)
      timer = setTimeout(() => setShown(false), 6000)
    }
    window.addEventListener(PIN_SAVE_FAILED, warn)
    return () => {
      window.removeEventListener(PIN_SAVE_FAILED, warn)
      clearTimeout(timer)
    }
  }, [])
  return shown ? (
    <div
      role="alert"
      style={{
        position: "fixed",
        zIndex: 100,
        bottom: 24,
        left: "50%",
        transform: "translateX(-50%)",
        width: "max-content",
        maxWidth: "90%",
        background: "var(--text)",
        color: "var(--bg)",
        borderRadius: 8,
        padding: "12px 16px",
        pointerEvents: "none",
      }}
    >
      {t("No se pudieron guardar los canales fijados en este dispositivo.")}
    </div>
  ) : null
}
