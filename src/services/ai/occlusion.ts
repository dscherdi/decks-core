import type { ILogger } from "../../database/DatabaseService.interface";
import type { OcclusionMask } from "../occlusion/OcclusionV2.types";
import type { HttpClient } from "./HttpClient";
import { DECKS_OCCLUSION } from "./models";
import { createProvider } from "./providers";
import type { AiProviderConfig, RefactorImage } from "./types";

/** "labels" masks the printed labels; "parts" names the parts of an image without labels. */
export type OcclusionFindMode = "labels" | "parts";

/** Coordinate order a model is asked for: `yx` = [ymin, xmin, ymax, xmax], `xy` = [x1, y1, x2, y2]. */
export type BoxConvention = "yx" | "xy";

export interface OcclusionFindRequest {
  /** The image as sent: JPEG, at most {@link OCCLUSION_IMAGE_EDGE} px on its long edge. */
  image: RefactorImage;
  /** Pixel size of the sent image. */
  width: number;
  height: number;
  mode: OcclusionFindMode;
  /** Names to find, one mask each. Empty finds everything. */
  terms?: string[];
  signal?: AbortSignal;
}

/** A proposed mask before it gets an id, in percent of the image. */
export interface FoundMask {
  x: number;
  y: number;
  w: number;
  h: number;
  answer: string;
}

export interface OcclusionFindResult {
  /** A short name for the image; may be empty. */
  title: string;
  masks: FoundMask[];
}

/** Longest edge, in px, of the image sent to find masks. */
export const OCCLUSION_IMAGE_EDGE = 1600;

/** Terms cleaned from a comma or line separated field. */
export function parseOcclusionTerms(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[,\n;]/)) {
    const term = raw.trim().slice(0, 120);
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length === 100) break;
  }
  return out;
}

/** The minimal request own-key providers receive. */
export function buildOcclusionPrompt(
  mode: OcclusionFindMode,
  terms: string[],
  convention: BoxConvention,
): { system: string; user: string } {
  const system =
    "You place the masks for image-occlusion flashcards: the learner sees the image with one part hidden " +
    "and recalls what it is. Reply with JSON only.";
  const what =
    mode === "parts"
      ? "Put one mask on each part of the image a learner should be able to name, and answer with the part's name in the image's language (English if the image has no text)."
      : "Put one mask on each printed label that names a part of the image. The mask covers all of the label's text and nothing else; the answer is the label as printed, wrapped lines joined. Leave out titles, captions and credits.";
  const box =
    convention === "yx"
      ? '"box_2d":[ymin,xmin,ymax,xmax]'
      : '"bbox_2d":[x_min,y_min,x_max,y_max]';
  const parts = [what];
  if (terms.length) parts.push(`Only these, one mask each: ${terms.join(", ")}`);
  parts.push(
    `Return {"title":"<a short name for the image>","masks":[{${box},"answer":"..."}]} with coordinates on a 0–1000 scale of the image's width and height.`,
  );
  return { system, user: parts.join("\n\n") };
}

interface RawMask {
  x?: unknown;
  y?: unknown;
  w?: unknown;
  h?: unknown;
  box_2d?: unknown;
  bbox_2d?: unknown;
  box?: unknown;
  bbox?: unknown;
  answer?: unknown;
  label?: unknown;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseJsonLoose(text: string): unknown {
  const s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const tries = [s];
  const a = s.indexOf("["), o = s.indexOf("{");
  if (a >= 0 && (o < 0 || a < o)) tries.push(s.slice(a, s.lastIndexOf("]") + 1));
  if (o >= 0) tries.push(s.slice(o, s.lastIndexOf("}") + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {
      // next candidate
    }
  }
  // Near-JSON: pull each box and answer pair out with a pattern.
  const re = /"?b(?:ox|box)_?2?d?"?\s*[:_]?\s*\[?\s*(-?[\d.]+)[,\s]+(-?[\d.]+)[,\s]+(-?[\d.]+)[,\s]+(-?[\d.]+)\s*\]\s*,\s*"(?:answer|label)"\s*:\s*"([^"]*)"/g;
  const masks = [...s.matchAll(re)].map((m) => ({ bbox: m.slice(1, 5).map(Number), answer: m[5] }));
  return masks.length ? { masks } : null;
}

/**
 * Reads a reply in any shape seen in practice: percent boxes (`x, y, w, h`), or
 * 0–1000 boxes under `box_2d`/`bbox_2d` (pixel values when any exceeds 1000).
 */
export function parseOcclusionReply(
  text: string,
  convention: BoxConvention,
  size: { width: number; height: number },
): OcclusionFindResult {
  const obj = parseJsonLoose(text);
  if (!obj || typeof obj !== "object") return { title: "", masks: [] };
  const record = obj as { title?: unknown; masks?: unknown };
  const list: RawMask[] = Array.isArray(obj) ? (obj as RawMask[]) : Array.isArray(record.masks) ? (record.masks as RawMask[]) : [];
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const arrays = list
    .map((m) => m?.box_2d ?? m?.bbox_2d ?? m?.box ?? m?.bbox)
    .filter((b): b is number[] => Array.isArray(b) && b.length === 4 && b.every((v) => num(v) !== null));
  const pixels = arrays.some((b) => b.some((v) => v > 1000));
  const masks: FoundMask[] = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const answer = String(m.answer ?? m.label ?? "").trim();
    const px = num(m.x), py = num(m.y), pw = num(m.w), ph = num(m.h);
    if (px !== null && py !== null && pw !== null && ph !== null) {
      masks.push({ x: px, y: py, w: pw, h: ph, answer });
      continue;
    }
    const b = m.box_2d ?? m.bbox_2d ?? m.box ?? m.bbox;
    if (!Array.isArray(b) || b.length !== 4 || b.some((v) => num(v) === null)) continue;
    const v = b as number[];
    const [x1, y1, x2, y2] = m.box_2d !== undefined && convention === "yx" ? [v[1], v[0], v[3], v[2]] : v;
    const sx = pixels ? 100 / size.width : 0.1;
    const sy = pixels ? 100 / size.height : 0.1;
    masks.push({
      x: Math.min(x1, x2) * sx,
      y: Math.min(y1, y2) * sy,
      w: Math.abs(x2 - x1) * sx,
      h: Math.abs(y2 - y1) * sy,
      answer,
    });
  }
  return { title, masks };
}

const area = (m: { w: number; h: number }): number => Math.max(0, m.w) * Math.max(0, m.h);

function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export interface FinishMasksOptions {
  /** Pixel size of the image the boxes describe; sets the padding's proportions. */
  width: number;
  height: number;
  /** Masks already on the image. */
  existing?: OcclusionMask[];
  /** Leave out found masks that overlap an existing one. */
  keepExisting?: boolean;
  newId: () => string;
}

/** Share of a mask's height added on every side, so a label's last pixel row stays hidden. */
export const OCCLUSION_MASK_PAD = 0.15;

/** Found masks as editor masks: padded, clamped, without duplicates. */
export function finishFoundMasks(found: FoundMask[], opts: FinishMasksOptions): OcclusionMask[] {
  const { width, height } = opts;
  const minPad = 0.0025 * Math.max(width, height);
  const kept: OcclusionMask[] = [];
  for (const f of found) {
    if (!(f.w >= 0.3 && f.h >= 0.3)) continue;
    const pad = Math.max(minPad, OCCLUSION_MASK_PAD * (f.h * height) / 100);
    const px = (pad * 100) / width, py = (pad * 100) / height;
    const x = Math.max(0, f.x - px), y = Math.max(0, f.y - py);
    const x2 = Math.min(100, f.x + f.w + px), y2 = Math.min(100, f.y + f.h + py);
    if (x2 - x < 1 || y2 - y < 1) continue;
    const rx = round(x), ry = round(y);
    const box = { x: rx, y: ry, w: round(round(x2) - rx), h: round(round(y2) - ry) };
    if (kept.some((k) => overlap(k, box) > 0.5 * Math.min(area(k), area(box)))) continue;
    if (opts.keepExisting && opts.existing?.some((e) => overlap(e, box) > 0.3 * Math.min(area(e), area(box)))) continue;
    kept.push({ id: opts.newId(), ...box, answer: f.answer });
  }
  return kept;
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Proposes occlusion masks for an image. */
export class AiOcclusionService {
  constructor(
    private readonly http: HttpClient,
    private readonly logger?: ILogger,
  ) {}

  async find(config: AiProviderConfig, req: OcclusionFindRequest): Promise<OcclusionFindResult> {
    const terms = req.terms ?? [];
    const size = { width: req.width, height: req.height };
    this.logger?.debug(`AI occlusion: ${req.mode}, ${terms.length} terms`);
    if (config.provider === "decks-pro") {
      const provider = createProvider({ ...config, model: DECKS_OCCLUSION }, this.http);
      const raw = await provider.complete({
        system: "",
        user: "",
        images: [req.image],
        rawOcclusion: { mode: req.mode, terms, width: req.width, height: req.height },
        json: false,
        signal: req.signal,
      });
      return parseOcclusionReply(raw, "xy", size);
    }
    const convention: BoxConvention = config.provider === "gemini" ? "yx" : "xy";
    const { system, user } = buildOcclusionPrompt(req.mode, terms, convention);
    const raw = await createProvider(config, this.http).complete({
      system,
      user,
      images: [req.image],
      json: true,
      signal: req.signal,
    });
    return parseOcclusionReply(raw, convention, size);
  }
}
