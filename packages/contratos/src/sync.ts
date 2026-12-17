import { z } from "zod"
import { LoginSchema } from "./contracts"

// La sincronización entre dispositivos (D57; la extensión y Android): los canales fijados y «Seguir viendo», los canales
// recientes (RecentChannelSchema, en contracts.ts) y por dónde va cada VOD. Lo que llega de otro dispositivo se valida
// con estos esquemas antes de tocar lo guardado aquí.

// Conservamos también el último «desfijar» para que una copia vieja de otro dispositivo no lo deshaga.
export const PinChangeSchema = z.object({
  login: LoginSchema,
  pinned: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
})
export type PinChange = z.infer<typeof PinChangeSchema>

// Por dónde va un VOD (vod-progress.ts, en @goodttv/interfaz), con los límites de lo que guarda la app: lo que llega de
// fuera no puede ocupar más.
export const VodProgressSchema = z.object({
  at: z.number().nonnegative(), // s
  createdAt: z.string().max(40),
  displayName: z.string().max(60),
  id: z.string().regex(/^\d{1,20}$/),
  login: z.string().max(25),
  seconds: z.number().positive(), // duración
  thumbnail: z.string().max(512).nullable(),
  title: z.string().max(200),
  updatedAt: z.number().int().nonnegative(), // ms
})
export type VodProgress = z.infer<typeof VodProgressSchema>
export const VOD_PROGRESS_LIMIT = 100 // los más recientes; los demás se olvidan

// Lo que la interfaz sabe de la sincronización. El código es el secreto que comparten los dispositivos: quien lo tiene
// lee y escribe lo sincronizado.
export type SyncStatus =
  | { readonly kind: "off" }
  | {
      readonly kind: "on"
      readonly code: string
      // La última ronda que habló con algún relay (ms); null si aún ninguna.
      readonly syncedAt: number | null
      // Por qué no se pudo la última vez (un mensaje para tMensaje); null si fue bien.
      readonly problem: string | null
    }

// Unirse con el código de otro dispositivo: si no vale, por qué.
export type SyncJoinResult =
  | { readonly joined: true; readonly status: SyncStatus }
  // codigo: no es un código; vacio: ningún relay tiene nada con él; red: no contesta ningún relay; permiso: el
  // navegador no ha dado el suyo (Firefox pregunta antes de enviar nada fuera).
  | { readonly joined: false; readonly reason: "codigo" | "permiso" | "red" | "vacio" }
