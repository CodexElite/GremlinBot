import { z } from 'zod';
import { ValidationError } from '../../core/errors.js';
import { validateTimeZone } from './local-time.js';

/**
 * Input validation for the schedule domain (Spec §7: every input is
 * validated with a schema validator before any state change). All
 * failures are ValidationError with a plain-language message.
 */

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, what: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`${what} is invalid — ${problems}.`);
  }
  return result.data;
}

/** Weekday 0–6, 0 = Sunday (matches the schedule_slots CHECK). */
export const WeekdaySchema = z.number().int().min(0).max(6);

export const LocalTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)');

const trimmed = (max: number, min = 0): z.ZodType<string> =>
  z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    min > 0 ? z.string().min(min).max(max) : z.string().max(max),
  );

/** Schedule/instance title: 1–100 characters after trimming. */
export const TitleSchema = trimmed(100, 1);
/** Optional category: at most 100 characters after trimming. */
export const CategorySchema = z
  .preprocess((value) => (typeof value === 'string' ? value.trim() : value), z.string().max(100))
  .nullish()
  .transform((value) => (value === undefined || value === '' ? null : value));
/** Optional note: at most 500 characters after trimming. */
export const NoteSchema = z
  .preprocess((value) => (typeof value === 'string' ? value.trim() : value), z.string().max(500))
  .nullish()
  .transform((value) => (value === undefined || value === '' ? null : value));

export const TimeZoneSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        validateTimeZone(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'must be a valid IANA timezone name such as America/New_York' },
  );

export const CreateSlotInputSchema = z.object({
  weekday: WeekdaySchema,
  localTime: LocalTimeSchema,
  title: TitleSchema,
  category: CategorySchema,
});

export const AddInstanceInputSchema = z.object({
  startUtcMs: z.number().int().positive(),
  title: TitleSchema,
  category: CategorySchema,
  note: NoteSchema,
});

export const MoveInstanceInputSchema = z.object({
  newStartUtcMs: z.number().int().positive(),
  note: NoteSchema,
});

export const RestDayInputSchema = z.object({
  /** Local date YYYY-MM-DD in the guild timezone. */
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD'),
  note: NoteSchema,
});

export type CreateSlotInput = z.infer<typeof CreateSlotInputSchema>;
export type AddInstanceInput = z.infer<typeof AddInstanceInputSchema>;
export type MoveInstanceInput = z.infer<typeof MoveInstanceInputSchema>;
export type RestDayInput = z.infer<typeof RestDayInputSchema>;

export function parseCreateSlot(input: unknown): CreateSlotInput {
  return parseOrThrow(CreateSlotInputSchema, input, 'Schedule slot');
}

export function parseAddInstance(input: unknown): AddInstanceInput {
  return parseOrThrow(AddInstanceInputSchema, input, 'Schedule instance');
}

export function parseMoveInstance(input: unknown): MoveInstanceInput {
  return parseOrThrow(MoveInstanceInputSchema, input, 'Move');
}

export function parseRestDay(input: unknown): RestDayInput {
  return parseOrThrow(RestDayInputSchema, input, 'Rest day');
}

export function parseTimeZone(input: unknown): string {
  return parseOrThrow(TimeZoneSchema, input, 'Timezone');
}
