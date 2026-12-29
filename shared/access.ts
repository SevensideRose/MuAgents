import { z } from 'zod'
import { NonBlank } from './base.ts'

export const api = '/api/v1'
export const healthPath = '/health'
export const accessPath = '/access'
export const Health = z.strictObject({ status: z.literal('ok') })
export const Exchange = z.strictObject({ token: NonBlank })
export const Access = z.strictObject({ csrfToken: NonBlank })
