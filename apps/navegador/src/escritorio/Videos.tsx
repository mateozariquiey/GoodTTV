import type { VideoCard } from "@goodttv/contratos"
import {
  formatAgo,
  formatClock,
  loadVisibleImage,
  prefetchVodMaster,
  t,
  useChannelVods,
  useFirstVod,
  useIdioma,
  useUnfinishedVods,
  vodTileProgress,
} from "@goodttv/interfaz"
import { FilmStripIcon } from "@phosphor-icons/react"
import { memo } from "react"
import { warmVod } from "./prewarm"
import { routeHash } from "./routes"

// Los vídeos de un canal (VOD-1 y COL-2): debajo de la ficha del canal, o en su sitio si no está en directo, y debajo
// de un VOD, los demás del canal. Encima, en una fila, los suyos que tienes a medias. Cada tarjeta dice si ya lo viste o
// por dónde ibas; al pasar el ratón, se pide ya su lista (vod-cache.ts).

export const VideoTile = ({
  channel,
  current = false,
  video,
}: {
  readonly channel?: string // en «Seguir viendo»: de quién es
  readonly current?: boolean // el que se está viendo
  readonly video: Pick<VideoCard, "createdAt" | "id" | "seconds" | "thumbnail" | "title"> &
    Partial<Pick<VideoCard, "views">>
}) => {
  const { ratio, seen } = vodTileProgress(video.id, current)
  const prepare = useFirstVod(current ? null : video.id, prefetchVodMaster)
  return (
    <a
      aria-current={current ? "page" : undefined}
      className="video-tile"
      data-vod-id={current ? undefined : video.id}
      href={routeHash({ id: video.id, view: "vod" })}
      // El que se está viendo no se vuelve a abrir: su dirección no lleva el segundo ni el directo del que se vino al
      // retroceder, y se perdía «Ir al directo».
      onClick={current ? (event) => event.preventDefault() : undefined}
      onFocus={current ? undefined : () => warmVod(video.id)}
      ref={prepare}
      title={video.title}
    >
      <span className="video-tile__picture">
        {video.thumbnail === null ? (
          // Twitch no hace la miniatura de una emisión hasta que acaba: sin ella, la tarjeta parecía rota.
          <FilmStripIcon aria-hidden="true" className="video-tile__empty" />
        ) : (
          <img
            alt=""
            data-src={video.thumbnail}
            decoding="async"
            key={video.thumbnail}
            ref={loadVisibleImage}
          />
        )}
        <span className="video-tile__length">{formatClock(video.seconds)}</span>
        {current ? (
          <span className="video-tile__seen">{t("Viéndolo")}</span>
        ) : seen ? (
          <span className="video-tile__seen">{t("Visto")}</span>
        ) : null}
        {ratio === null ? null : (
          <span className="video-tile__progress">
            <i style={{ width: `${Math.min(100, ratio * 100)}%` }} />
          </span>
        )}
      </span>
      <span className="video-tile__title">{video.title || t("Sin título")}</span>
      <span className="video-tile__meta">
        {channel === undefined ? null : <b>{channel} · </b>}
        {formatAgo(video.createdAt)}
      </span>
    </a>
  )
}

// Memoizado: el canal y el VOD se vuelven a pintar a menudo (la hora, el chat, la posición del vídeo), y la lista no
// cambia con eso.
export const ChannelVideos = memo(function ChannelVideos({
  current,
  login,
  offline,
  title,
}: {
  readonly current?: string // el VOD que se está viendo
  readonly login: string
  readonly offline: boolean
  readonly title?: string
}) {
  useIdioma() // con memo no se vuelve a pintar solo al cambiar el idioma
  const loaded = useChannelVods(login)
  // Los suyos a medias, sin el que se está viendo.
  const unfinished = useUnfinishedVods(login, current)
  if (window.api.vods === undefined) return null
  const videos = loaded.kind === "ready" ? (loaded.list?.videos ?? []) : []
  return (
    <section aria-label={t("Vídeos")} className={`videos${offline ? " videos--offline" : ""}`}>
      {unfinished.length === 0 ? null : (
        <>
          <h2 className="videos__title">{t("Seguir viendo")}</h2>
          <div className="videos__row">
            {unfinished.map((entry) => (
              <VideoTile key={entry.id} video={entry} />
            ))}
          </div>
        </>
      )}
      <h2 className="videos__title">
        {title ?? (offline ? t("Sus últimas emisiones") : t("Emisiones anteriores"))}
      </h2>
      {loaded.kind === "loading" ? (
        <p className="videos__note">{t("Cargando…")}</p>
      ) : loaded.kind === "error" ? (
        <p className="videos__note">{t("No se pudieron cargar.")}</p>
      ) : videos.length === 0 ? (
        <p className="videos__note">
          {t("Este canal no guarda sus emisiones, o son solo para suscriptores.")}
        </p>
      ) : (
        <div className="videos__grid">
          {videos.map((video) => (
            <VideoTile current={video.id === current} key={video.id} video={video} />
          ))}
        </div>
      )}
    </section>
  )
})
