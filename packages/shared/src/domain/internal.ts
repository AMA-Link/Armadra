import { z } from "zod";
import { lazySchema } from "../lazy-schema.js";

export const timestampSchema = lazySchema(() =>
  z.string().datetime({ offset: true }),
);
