import type { ChannelCard, RecentChannel, StreamCard } from "@goodttv/contratos"

// What the player and the lists need to know about a channel, whatever list it came from.
export type Channel = {
  readonly category?: string
  readonly displayName: string
  readonly followers?: number
  readonly live?: boolean
  readonly login: string
  readonly profileImageUrl?: string
  readonly startedAt?: string
  readonly thumbnailUrl?: string
  readonly title?: string
  readonly userId?: string
  readonly viewerCount?: number
}

export const fromStream = (stream: StreamCard): Channel => ({
  category: stream.category,
  displayName: stream.userName,
  live: true,
  login: stream.userLogin,
  ...(stream.profileImageUrl === undefined ? {} : { profileImageUrl: stream.profileImageUrl }),
  startedAt: stream.startedAt,
  thumbnailUrl: stream.thumbnailUrl,
  title: stream.title,
  userId: stream.userId,
  viewerCount: stream.viewerCount,
})

export const fromSearch = (card: ChannelCard): Channel => ({
  category: card.category,
  displayName: card.displayName,
  ...(card.followers === undefined ? {} : { followers: card.followers }),
  live: card.isLive,
  login: card.login,
  profileImageUrl: card.thumbnailUrl,
  title: card.title,
  userId: card.id,
  ...(card.viewerCount === undefined ? {} : { viewerCount: card.viewerCount }),
})

export const fromRecent = (
  recent: RecentChannel,
  stream: StreamCard | undefined,
  checking = false,
): Channel =>
  stream === undefined
    ? {
        displayName: recent.displayName,
        ...(checking ? {} : { live: false }),
        login: recent.login,
        ...(recent.profileImageUrl === undefined
          ? {}
          : { profileImageUrl: recent.profileImageUrl }),
        ...(recent.userId === undefined ? {} : { userId: recent.userId }),
      }
    : {
        ...fromStream(stream),
        ...(recent.profileImageUrl === undefined || stream.profileImageUrl !== undefined
          ? {}
          : { profileImageUrl: recent.profileImageUrl }),
      }

export const toRecent = (channel: Channel): RecentChannel => ({
  displayName: channel.displayName.slice(0, 60) || channel.login,
  login: channel.login,
  ...(channel.profileImageUrl === undefined ? {} : { profileImageUrl: channel.profileImageUrl }),
  ...(channel.userId === undefined ? {} : { userId: channel.userId }),
  watchedAt: Date.now(),
})

// Twitch preview URLs end in -{width}x{height}.jpg; ask for a sharper one for large previews. Con una versión
// (usePreviewVersion), la dirección cambia cuando toca renovar la miniatura, y el navegador la vuelve a pedir: el CDN
// de Twitch no mira la consulta, así que da la de ahora sin más coste.
export const previewAt = (
  url: string | undefined,
  width: number,
  height: number,
  version?: number,
) => {
  const sized = url?.replace(/-\d+x\d+\.(jpg|png|webp)$/, `-${width}x${height}.$1`)
  return sized === undefined || version === undefined ? sized : `${sized}?v=${version.toString(36)}`
}

// Las fotos de perfil de Twitch acaban en -profile_image-300x300.png, y existen en estos tamaños. Se pide la menor que
// cubre lo que ocupa en pantalla (cssPx por la densidad del aparato): una foto de la columna, de 32 px, pesa y ocupa
// en memoria la décima parte a 50 px que a 300.
const AVATAR_SIZES = [28, 50, 70, 150, 300] as const

export const avatarAt = (
  url: string,
  cssPx: number,
  density = globalThis.devicePixelRatio ?? 1,
) => {
  const size = AVATAR_SIZES.find((each) => each >= cssPx * density) ?? 300
  return url.replace(
    /-profile_image-\d+x\d+\.(png|jpe?g|webp)$/,
    `-profile_image-${size}x${size}.$1`,
  )
}

export const initials = (name: string): string =>
  name
    .replace(/[^\p{L}\p{N} _]/gu, "")
    .split(/[\s_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "?"
