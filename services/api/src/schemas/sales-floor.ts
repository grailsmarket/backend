import { z } from 'zod';

export const SalesFloorClub = z.string().trim().min(1).max(256).regex(/^[^,\u0000]+$/);

export const SalesFloorQuery = z.object({
  club: SalesFloorClub,
  period: z.enum(['1d', '7d', '30d']).default('7d'),
}).strict();
