import { z } from "zod";
import { lazySchema } from "../lazy-schema.js";

/**
 * `POST /api/workspaces/{id}/exports/{exportId}/png` —
 * docs/history/canvas-react-flow.md §2.5.
 *
 * Whatever is being exported — ink, a geo shape or a whole frame — only exists
 * as vectors inside the browser, so the web app is the only party that can
 * rasterise it. It uploads a `data:image/png;base64,…` URL and the runtime
 * drops the bytes into `<workspace>/.armadra/exports/<exportId>.png`, where a
 * linked agent reads them with its own file tools. The id only has to be a
 * uuid: it is not looked up as a node, which is what lets a whiteboard shape
 * be exported at all.
 */
export const MAX_EXPORT_PNG_BYTES = 8 * 1024 * 1024;

export const exportPngRequestSchema = lazySchema(() =>
  z.object({
    dataUrl: z
      .string()
      .max(MAX_EXPORT_PNG_BYTES)
      .refine((value) => value.startsWith("data:image/png;base64,"), {
        message: "Only base64 PNG data URLs may be exported",
      }),
  }),
);

export const exportPngResponseSchema = lazySchema(() =>
  z.object({
    /** Absolute path — what an agent is told to open. */
    path: z.string(),
    /** The same file relative to the workspace root — `ContextLink.content.pngPath`. */
    relativePath: z.string(),
    bytes: z.number().int().nonnegative(),
  }),
);

/**
 * `POST /api/workspaces/{id}/exports/{exportId}/text` — a code block put on
 * the board (contract §14.5). `exportId` is the source node's uuid; the file
 * lands at `.armadra/exports/acp/<exportId>/<name>` and the answer has the same
 * shape as the PNG export's.
 */
export const MAX_EXPORT_TEXT_BYTES = 1024 * 1024;

export const exportTextRequestSchema = lazySchema(() =>
  z.object({
    name: z
      .string()
      .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}$/)
      .refine((value) => !value.includes(".."), {
        message: "Export name must be a plain file name",
      }),
    content: z.string(),
  }),
);

export type ExportTextRequest = z.infer<typeof exportTextRequestSchema>;
export type ExportPngRequest = z.infer<typeof exportPngRequestSchema>;
export type ExportPngResponse = z.infer<typeof exportPngResponseSchema>;
export type ExportNodePngRequest = ExportPngRequest;
export type ExportNodePngResponse = ExportPngResponse;
