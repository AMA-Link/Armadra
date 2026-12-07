// Canvas 绘制：按层收集 KindSpec.paint，可见区离屏位图缓存；平移挪位，缩放中
// 按比例拉伸贴图并在停手 `ZOOM_SETTLE_MS` 后重栅格化，点阵用重复 CanvasPattern 平铺。
import {
  rectInflate,
  type Entity,
  type EntityId,
  type Scene,
} from "../../core";
import type { Camera, DomKindSpec, DomPaintEnv } from "../types";
import { browserEnv, type RenderEnv } from "./env";
import type { Layers } from "./layers";

export const DOT_GAP = 20;
export const MIN_DOT_PITCH = 10;
const MAX_DOTS = 20000;
const BLEED = 16;
export const PAD = 256;
export const ZOOM_SETTLE_MS = 140;

type Cam = { x: number; y: number; zoom: number };
type Size = { width: number; height: number; dpr: number };
type LayerCache = Cam & Size & { surface: HTMLCanvasElement | null };

export interface PaintSettings {
  theme: "light" | "dark";
  dots: boolean;
  color(name: string): string;
  image(key: string): CanvasImageSource | undefined;
  selected(id: EntityId): boolean;
}
export interface PainterDeps {
  layers: Layers;
  scene: Scene;
  camera: Camera;
  kind(kind: string): DomKindSpec | undefined;
  env?: RenderEnv;
  settings?: Partial<PaintSettings>;
}
export interface Painter {
  invalidate(): void;
  flush(): void;
  configure(settings: Partial<PaintSettings>): void;
  destroy(): void;
}

export function dotGap(zoom: number, w: number, h: number): number {
  if (!(zoom > 0)) return DOT_GAP;
  let gap = DOT_GAP;
  while (gap * zoom < MIN_DOT_PITCH || (w * h) / (gap * zoom) ** 2 > MAX_DOTS)
    gap *= 2;
  return gap;
}

export function createPainter(deps: PainterDeps): Painter {
  const { layers, scene, camera } = deps;
  const env = deps.env ?? browserEnv();
  let settings: PaintSettings = {
    theme: "light",
    dots: true,
    color: (name) => {
      if (name !== "dot") return name;
      return settings.theme === "dark"
        ? "rgba(255,255,255,0.18)"
        : "rgba(0,0,0,0.18)";
    },
    image: () => undefined,
    selected: () => false,
    ...deps.settings,
  };
  let pending: number | null = null;
  let zoomTimer: ReturnType<typeof setTimeout> | null = null;
  let dotTile: HTMLCanvasElement | null = null;
  let dotPattern: CanvasPattern | null = null;
  let dotKey = "";
  const caches = new Map<string, LayerCache>();
  let dirty = true;

  const clearZoom = (): void => {
    if (zoomTimer !== null) clearTimeout(zoomTimer);
    zoomTimer = null;
  };

  function drawDots(ctx: CanvasRenderingContext2D, cam: Cam, sz: Size): void {
    const pitch = dotGap(cam.zoom, sz.width, sz.height) * cam.zoom;
    const color = settings.color("dot");
    const step = Math.max(1, Math.round(pitch * sz.dpr));
    const size = Math.min(1.25, Math.max(0.6, cam.zoom)) * 2 * sz.dpr;
    const key = `${color}|${step}|${size.toFixed(2)}`;
    if (dotKey !== key) {
      dotTile ??= document.createElement("canvas");
      dotTile.width = dotTile.height = step;
      const tctx = dotTile.getContext("2d");
      if (tctx) {
        tctx.clearRect(0, 0, step, step);
        tctx.fillStyle = color;
        tctx.fillRect((step - size) / 2, (step - size) / 2, size, size);
      }
      dotPattern = ctx.createPattern(dotTile, "repeat");
      dotKey = key;
    }
    if (!dotPattern) return;
    const sx = (pitch * sz.dpr) / step;
    const ox =
      (((cam.x % pitch) + pitch) % pitch) * sz.dpr - (pitch * sz.dpr) / 2;
    const oy =
      (((cam.y % pitch) + pitch) % pitch) * sz.dpr - (pitch * sz.dpr) / 2;
    const [rw, rh] = [(sz.width * sz.dpr) / sx, (sz.height * sz.dpr) / sx];
    ctx.setTransform(sx, 0, 0, sx, ox, oy);
    ctx.fillStyle = dotPattern;
    ctx.fillRect(-ox / sx, -oy / sx, rw, rh);
  }

  function frame(force = false): void {
    pending = null;
    if (force) clearZoom();
    const sz = layers.size();
    const { width, height, dpr } = sz;
    const cam = camera.get();
    let hits: Entity[] | null = null;
    let deferredZoom = false;
    const paintEnv: DomPaintEnv = {
      ...settings,
      zoom: cam.zoom,
      dpr,
      selected: false,
    };
    for (const [canvas, layer] of [
      [layers.under, "canvas-under"],
      [layers.over, "canvas-over"],
    ] as const) {
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (layer === "canvas-under" && settings.dots) drawDots(ctx, cam, sz);
      let cache = caches.get(layer);
      const hit =
        !dirty &&
        cache &&
        cache.dpr === dpr &&
        cache.width === width &&
        cache.height === height
          ? cache
          : null;
      const sameZoom = hit !== null && hit.zoom === cam.zoom;
      if (!force && hit && !sameZoom && cam.zoom > 0 && hit.zoom > 0) {
        deferredZoom = true;
      } else if (
        !hit ||
        !sameZoom ||
        Math.abs(cam.x - hit.x) > PAD ||
        Math.abs(cam.y - hit.y) > PAD
      ) {
        const pad = (PAD + BLEED) / (cam.zoom || 1);
        hits ??= scene.query(rectInflate(camera.visible(), pad));
        const mine = hits.filter((e) => {
          const spec = deps.kind(e.kind);
          return spec?.layer === layer && !!spec.paint;
        });
        const surface = mine.length
          ? (cache?.surface ?? document.createElement("canvas"))
          : null;
        cache = { surface, ...cam, ...sz };
        caches.set(layer, cache);
        const sctx = surface?.getContext("2d");
        if (surface && sctx) {
          const [w, h] = [
            Math.round((width + 2 * PAD) * dpr),
            Math.round((height + 2 * PAD) * dpr),
          ];
          if (surface.width !== w || surface.height !== h) {
            surface.width = w;
            surface.height = h;
          } else {
            sctx.setTransform(1, 0, 0, 1, 0, 0);
            sctx.clearRect(0, 0, w, h);
          }
          const k = dpr * cam.zoom;
          sctx.setTransform(
            k,
            0,
            0,
            k,
            dpr * (cam.x + PAD),
            dpr * (cam.y + PAD),
          );
          for (const e of mine) {
            const box = scene.bounds(e.id);
            if (!box) continue;
            sctx.save();
            const envItem = { ...paintEnv, selected: settings.selected(e.id) };
            deps.kind(e.kind)!.paint!(sctx, { ...e, ...box }, envItem);
            sctx.restore();
          }
        }
      }
      if (!cache?.surface) continue;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const surf = cache.surface;
      if (cache.zoom === cam.zoom) {
        const dx = Math.round(dpr * (cam.x - cache.x - PAD));
        const dy = Math.round(dpr * (cam.y - cache.y - PAD));
        ctx.drawImage(surf, dx, dy);
      } else {
        const s = cam.zoom / cache.zoom;
        const dx = Math.round(dpr * (cam.x - (cache.x + PAD) * s));
        const dy = Math.round(dpr * (cam.y - (cache.y + PAD) * s));
        ctx.drawImage(
          surf,
          dx,
          dy,
          Math.round(surf.width * s),
          Math.round(surf.height * s),
        );
      }
    }
    if (deferredZoom) {
      clearZoom();
      zoomTimer = setTimeout(
        () => ((zoomTimer = null), invalidate()),
        ZOOM_SETTLE_MS,
      );
    }
    dirty = false;
  }

  const schedule = (): void => {
    pending ??= env.raf(() => frame(false));
  };
  const invalidate = (): void => {
    dirty = true;
    clearZoom();
    schedule();
  };
  const stops = [
    camera.subscribe(schedule),
    scene.subscribe((changed) => {
      for (const id of changed) {
        const e = scene.get(id);
        const l = e && deps.kind(e.kind)?.layer;
        if (!e || l === "canvas-under" || l === "canvas-over")
          return invalidate();
      }
    }),
  ];
  invalidate();

  return {
    invalidate,
    flush() {
      if (pending !== null) env.caf(pending);
      frame(true);
    },
    configure(next) {
      settings = { ...settings, ...next };
      invalidate();
    },
    destroy() {
      for (const stop of stops) stop();
      clearZoom();
      if (pending !== null) env.caf(pending);
      pending = null;
      dotTile = dotPattern = null;
      dotKey = "";
      caches.clear();
    },
  };
}
