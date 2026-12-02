import { z } from 'zod';
import { ValidationError } from '../../core/errors.js';
import { validateTimeZone } from './local-time.js';

/**
 * Input validation for the schedule domain (Spec §7: every input is
 * validated with a schema validator before any state change). All
 * failures are ValidationError with a plain-language message.
 */

/**
 * Parse `input` against a zod schema. All failures are one
 * ValidationError with a plain-language message listing every
 * problem (`path: message` pairs) — the service throws before any
 * state change.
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

/**
 * A trimmed string with a length cap: leading/trailing whitespace is
 * stripped before validation, so `"  Title  "` validates as
 * `"Title"` and a whitespace-only value validates as empty.
 */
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

/** Input for creating a recurring template. */
export const CreateSlotInputSchema = z.object({
  weekday: WeekdaySchema,
  localTime: LocalTimeSchema,
  title: TitleSchema,
  category: CategorySchema,
});

/** Input for adding a one-off broadcast. */
export const AddInstanceInputSchema = z.object({
  startUtcMs: z.number().int().positive(),
  title: TitleSchema,
  category: CategorySchema,
  note: NoteSchema,
});

/** Input for moving a broadcast to a new start time. */
export const MoveInstanceInputSchema = z.object({
  newStartUtcMs: z.number().int().positive(),
  note: NoteSchema,
});

/** Input for marking a recurring occurrence a rest day. */
export const RestDayInputSchema = z.object({
  /** Local date YYYY-MM-DD in the guild timezone. */
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD'),
  note: NoteSchema,
});

/** Validated input for creating a recurring template. */
export type CreateSlotInput = z.infer<typeof CreateSlotInputSchema>;
/** Validated input for adding a one-off broadcast. */
export type AddInstanceInput = z.infer<typeof AddInstanceInputSchema>;
/** Validated input for moving a broadcast. */
export type MoveInstanceInput = z.infer<typeof MoveInstanceInputSchema>;
/** Validated input for marking a rest day. */
export type RestDayInput = z.infer<typeof RestDayInputSchema>;

/** Validate and normalize a create-slot input. Throws ValidationError. */
export function parseCreateSlot(input: unknown): CreateSlotInput {
  return parseOrThrow(CreateSlotInputSchema, input, 'Schedule slot');
}

/** Validate and normalize an add-instance input. Throws ValidationError. */
export function parseAddInstance(input: unknown): AddInstanceInput {
  return parseOrThrow(AddInstanceInputSchema, input, 'Schedule instance');
}

/** Validate and normalize a move-instance input. Throws ValidationError. */
export function parseMoveInstance(input: unknown): MoveInstanceInput {
  return parseOrThrow(MoveInstanceInputSchema, input, 'Move');
}

/** Validate and normalize a rest-day input. Throws ValidationError. */
export function parseRestDay(input: unknown): RestDayInput {
  return parseOrThrow(RestDayInputSchema, input, 'Rest day');
}

/**
 * Validate a timezone setting value: it must be a known IANA name.
 * Throws ValidationError otherwise — an invalid stored setting fails
 * closed at the call site instead of silently rendering in the wrong
 * zone.
 */
export function parseTimeZone(input: unknown): string {
  return parseOrThrow(TimeZoneSchema, input, 'Timezone');
}
