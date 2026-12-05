import { z } from "zod";

export const ProviderKeyVendorSchema = z.enum(["gemini", "xai"]);
export const ProviderKeyStatusSchema = z
  .strictObject({
    gemini: z.boolean(),
    xai: z.boolean(),
    unreadable: z.array(ProviderKeyVendorSchema).optional(),
    keyLast4: z
      .partialRecord(ProviderKeyVendorSchema, z.string().length(4))
      .refine((hints) => Object.values(hints).some((hint) => hint !== undefined))
      .optional(),
  })
  .refine((status) => status.unreadable?.every((vendor) => !status[vendor]) ?? true)
  .refine((status) =>
    ProviderKeyVendorSchema.options.every(
      (vendor) => status.keyLast4?.[vendor] === undefined || status[vendor],
    ),
  );
export type ProviderKeyStatus = z.infer<typeof ProviderKeyStatusSchema>;
