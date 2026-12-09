import { z } from "zod";

/** An optional non-negative integer query parameter within [min, max], defaulting to `fallback`. */
export const intParam = (min: number, max: number, fallback: number) =>
  z
    .string()
    .regex(/^\d{1,15}$/, "Expected a non-negative integer")
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
    .optional()
    .transform((value) => value ?? fallback);

/** "true"/"1"/"false"/"0" query flags. */
export const flagParam = z
  .enum(["true", "1", "false", "0"])
  .optional()
  .transform((value) => value === "true" || value === "1");

/** An optional query string that treats the empty string as missing. */
export const optionalParam = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value === "" ? undefined : value));

export const conflictPolicy = z.enum(["version", "rename", "fail"]);
export const messageText = z.string().max(1000);
