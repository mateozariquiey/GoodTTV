import { z } from "zod"
import type {
  ChatBatch,
  ChatEmoteGroups,
  ChatOpenInput,
  ChatSendInput,
  ChatSendResult,
  ReplayMessage,
} from "./chat"
import type { SyncJoinResult, SyncStatus } from "./sync"
import type { LiveArchive, ReplayInput, Storyboard, VideoDetail, VideoList } from "./vods"

export const ClientIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]{20,64}$/)
  .brand<"ClientId">()

export const LoginSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_]{1,25}$/)
  .transform((login) => login.toLowerCase())

export const UserIdSchema = z.string().regex(/^[0-9]{1,20}$/)

// Cuántos pedir. Solo la primera página: nadie pide las siguientes.
export const ListInputSchema = z.object({
  first: z.number().int().min(1).max(100).default(20),
})

export const LanguageSchema = z.string().regex(/^[a-z]{2}$/)

export const SearchInputSchema = ListInputSchema.extend({
  query: z.string().trim().min(1).max(100),
})

export const LoginsInputSchema = z.array(LoginSchema).max(100)

export const StreamCardSchema = z.object({
  category: z.string(),
  id: z.string(),
  profileImageUrl: z.url().optional(),
  startedAt: z.string(),
  thumbnailUrl: z.url(),
  title: z.string(),
  userId: z.string(),
  userLogin: z.string(),
  userName: z.string(),
  viewerCount: z.number().int().nonnegative(),
})

// Una categoría del directorio (D49), con lo que se ve de ella ahora.
export const CategorySlugSchema = z.string().regex(/^[a-z0-9-]{1,120}$/)
export const CategoryCardSchema = z.object({
  boxArtUrl: z.url().optional(),
  channelCount: z.number().int().nonnegative(),
  id: z.string(),
  name: z.string(),
  slug: CategorySlugSchema,
  viewerCount: z.number().int().nonnegative(),
})
export const CategoryStreamsSchema = z.object({
  category: CategoryCardSchema,
  streams: z.array(StreamCardSchema).max(100),
})

export const ChannelCardSchema = z.object({
  category: z.string(),
  displayName: z.string(),
  // Con la búsqueda de invitado (la extensión y Android): seguidores y, en directo, espectadores.
  followers: z.number().int().nonnegative().optional(),
  id: z.string(),
  isLive: z.boolean(),
  login: z.string(),
  thumbnailUrl: z.url(),
  title: z.string(),
  viewerCount: z.number().int().nonnegative().optional(),
})

export const DeviceChallengeSchema = z.object({
  expiresAt: z.string(),
  flowId: z.string(),
  intervalSeconds: z.number().int().positive(),
  userCode: z.string(),
  verificationUri: z.url(),
})

const GuestAuthSchema = z.object({ kind: z.literal("guest") })
const AuthorizingAuthSchema = z.object({
  challenge: DeviceChallengeSchema,
  kind: z.literal("authorizing"),
})
const AuthenticatedAuthSchema = z.object({
  // Con permiso para escribir en el chat (user:write:chat); solo lo piden la extensión y Android.
  canChat: z.literal(true).optional(),
  displayName: z.string(),
  kind: z.literal("authenticated"),
  login: z.string(),
  profileImageUrl: z.url().optional(),
})
const AuthErrorSchema = z.object({
  kind: z.literal("error"),
  message: z.string(),
})

export const AuthSnapshotSchema = z.discriminatedUnion("kind", [
  GuestAuthSchema,
  AuthorizingAuthSchema,
  AuthenticatedAuthSchema,
  AuthErrorSchema,
])

// What the app knows about its own configuration; never includes tokens.
export const AppStatusSchema = z.object({
  secureStorage: z.boolean(),
  version: z.string(),
  // Chromium's own verdict, e.g. "enabled" (hardware) or "unavailable_software".
  videoDecode: z.string().max(60),
})

export const RecentChannelSchema = z.strictObject({
  displayName: z.string().min(1).max(60),
  login: LoginSchema,
  profileImageUrl: z.url().max(512).optional(),
  userId: UserIdSchema.optional(),
  watchedAt: z.number().int().nonnegative(),
})
export const RECENTS_LIMIT = 20
export const RecentsListSchema = z.array(RecentChannelSchema).max(RECENTS_LIMIT)

// Lo último que se vio en Inicio con la cuenta vinculada, para enseñarlo nada más abrir mientras llega lo de ahora. Sin
// tokens: solo lo que se ve. Cada versión lo guarda a su manera (window.api.home).
export const SavedHomeSchema = z.object({
  account: AuthenticatedAuthSchema,
  following: z.array(StreamCardSchema).max(100), // loadHome pide 100
  popular: z.array(StreamCardSchema).max(100),
  recentLive: z.array(StreamCardSchema).max(RECENTS_LIMIT),
  recents: RecentsListSchema,
  savedAt: z.number().int().nonnegative(),
})

// Retraso del directo con el reproductor propio (variante privada, D11): «sin-paradas» deja un margen fijo que cubre
// las pausas globales; «adaptativo» lo deja solo tras la primera; «directo» no añade retraso ni rellena las pausas.
export const LatencyModeSchema = z.enum(["sin-paradas", "adaptativo", "directo"])
export type LatencyMode = z.infer<typeof LatencyModeSchema>

export const PreferencesSchema = z.strictObject({
  chatScale: z.enum(["normal", "large"]),
  chatVisible: z.boolean(),
  latencyMode: LatencyModeSchema,
})
export const PreferencesPatchSchema = PreferencesSchema.partial()

// El idioma elegido en la TV (D35): «sistema» sigue al del sistema. La extensión y Android lo guardan en la página.
export const IdiomaElegidoSchema = z.enum(["sistema", "es", "en"])
export const IdiomaInicialSchema = z.strictObject({
  elegido: IdiomaElegidoSchema,
  sistema: z.string().max(40), // BCP 47, el primero de los idiomas del sistema
})
export type IdiomaInicial = z.infer<typeof IdiomaInicialSchema>

export const InputActionSchema = z.enum([
  "up",
  "down",
  "left",
  "right",
  "ok",
  "back",
  "play-pause",
  "play",
  "pause",
])

export const KeyProbeSchema = z.strictObject({
  action: InputActionSchema.nullable(),
  code: z.string().max(40),
  key: z.string().max(40),
})

export type AppStatus = z.infer<typeof AppStatusSchema>
export type AuthSnapshot = z.infer<typeof AuthSnapshotSchema>
export type ChannelCard = z.infer<typeof ChannelCardSchema>
export type ClientId = z.infer<typeof ClientIdSchema>
export type DeviceChallenge = z.infer<typeof DeviceChallengeSchema>
export type InputAction = z.infer<typeof InputActionSchema>
export type KeyProbe = z.infer<typeof KeyProbeSchema>
export type ListInput = z.input<typeof ListInputSchema>
export type Preferences = z.infer<typeof PreferencesSchema>
export type PreferencesPatch = z.infer<typeof PreferencesPatchSchema>
export type RecentChannel = z.infer<typeof RecentChannelSchema>
export type SavedHome = z.infer<typeof SavedHomeSchema>
export type SearchInput = z.input<typeof SearchInputSchema>
export type StreamCard = z.infer<typeof StreamCardSchema>
export type CategoryCard = z.infer<typeof CategoryCardSchema>
export type CategoryStreams = z.infer<typeof CategoryStreamsSchema>

// The only capability object the renderer receives. No tokens, URLs or generic methods.
export interface AppApi {
  readonly app: {
    readonly status: () => Promise<AppStatus>
  }
  readonly auth: {
    readonly begin: () => Promise<DeviceChallenge>
    readonly logout: () => Promise<void>
    readonly snapshot: () => Promise<AuthSnapshot>
  }
  readonly catalog: {
    // Dentro de la página se pueden mostrar los directos mientras llegan las fotos que falten.
    readonly followed: (
      input: ListInput,
      onStreams?: (streams: readonly StreamCard[]) => void,
    ) => Promise<readonly StreamCard[]>
    readonly search: (input: SearchInput) => Promise<readonly ChannelCard[]>
    readonly streamsByLogin: (logins: readonly string[]) => Promise<readonly StreamCard[]>
    // Fijados en directo, también sin cuenta (extensión y Android).
    readonly live?: (logins: readonly string[]) => Promise<readonly StreamCard[]>
    // Si la cuenta sigue a ese canal (SEG-1, con user:read:follows); solo la extensión y Android lo enseñan.
    readonly follows?: (broadcasterId: string) => Promise<boolean>
    // Un canal por su nombre, sin cuenta: para completar uno abierto por la dirección. null si no existe.
    readonly channel: (login: string) => Promise<ChannelCard | null>
    // Los directos más vistos, como invitado (también con cuenta): «Populares» de Inicio.
    readonly popular: (language: string) => Promise<readonly StreamCard[]>
    // El directorio (D49), como invitado: las categorías con más espectadores ahora, y los directos más vistos de una
    // por su nombre de dirección («just-chatting»); null si no existe.
    readonly categories: () => Promise<readonly CategoryCard[]>
    readonly category: (slug: string) => Promise<CategoryStreams | null>
  }
  readonly chat: {
    readonly close: () => Promise<void>
    readonly onBatch: (listener: (batch: ChatBatch) => void) => () => void
    readonly open: (input: ChatOpenInput) => Promise<number>
    // Solo donde se puede escribir (no en la TV, D24).
    readonly send?: (input: ChatSendInput) => Promise<ChatSendResult>
    readonly emotes?: (input: ChatOpenInput) => Promise<ChatEmoteGroups>
  }
  // Inicio de la última vez (SavedHomeSchema); null si no hay nada guardado.
  readonly home: {
    readonly forget: () => Promise<void>
    readonly save: (home: SavedHome) => Promise<void>
    readonly saved: () => Promise<SavedHome | null>
  }
  readonly input: {
    readonly onAction: (listener: (action: InputAction) => void) => () => void
    readonly onProbe: (listener: (probe: KeyProbe) => void) => () => void
    readonly setProbing: (active: boolean) => Promise<void>
    readonly setTextEntry: (active: boolean) => Promise<void>
  }
  readonly player: {
    readonly setWatching: (active: boolean) => Promise<void>
  }
  // Solo la TV: lo elegido y el idioma del sistema, ya leídos al cargar la página (para pintar la primera imagen en
  // su idioma), y cómo guardar otro.
  readonly idioma?: IdiomaInicial & {
    readonly elegir: (valor: IdiomaInicial["elegido"]) => Promise<void>
  }
  readonly preferences: {
    readonly get: () => Promise<Preferences>
    readonly update: (patch: PreferencesPatch) => Promise<Preferences>
  }
  readonly recents: {
    readonly add: (channel: RecentChannel) => Promise<readonly RecentChannel[]>
    readonly list: () => Promise<readonly RecentChannel[]>
  }
  // La sincronización de «Seguir viendo» con los otros dispositivos de la persona (D57): solo la extensión y Android.
  readonly sync?: {
    // Lo guardado aquí ha cambiado: se publica enseguida (urgent) o al ritmo de la reproducción.
    readonly changed: (urgent: boolean) => void
    readonly disable: () => Promise<SyncStatus>
    readonly enable: () => Promise<SyncStatus>
    readonly join: (code: string) => Promise<SyncJoinResult>
    readonly now: () => Promise<SyncStatus>
    // Ha cambiado lo guardado aquí con lo de otro dispositivo («datos») o el estado de la sincronización («estado»).
    readonly onChange: (listener: (change: "datos" | "estado") => void) => () => void
    // Cuando acaba la ronda en curso, o tras un plazo corto: antes de decidir dónde reanudar un VOD.
    readonly settled: () => Promise<void>
    readonly status: () => Promise<SyncStatus>
  }
  // Los VOD (VOD-1): solo la extensión y Android (D24). playback: la lista maestra para el reproductor.
  readonly vods?: {
    // La emisión en curso y su VOD, para retroceder el directo (DVR-1).
    readonly archive: (login: string) => Promise<LiveArchive | null>
    readonly comments: (input: ReplayInput) => Promise<readonly ReplayMessage[]>
    readonly get: (id: string) => Promise<VideoDetail | null>
    readonly list: (login: string) => Promise<VideoList | null>
    readonly playback: (id: string) => Promise<string>
    readonly playbacks: (
      id: string,
      others: readonly string[],
    ) => Promise<ReadonlyMap<string, string>>
    readonly storyboard: (url: string) => Promise<Storyboard | null>
  }
}
