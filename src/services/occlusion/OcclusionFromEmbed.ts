import { OcclusionV2Parser } from "./OcclusionV2Parser";
import { OCCLUSION_V2_VERSION } from "./OcclusionV2.types";

export interface OcclusionFromEmbed {
  text: string;
  /** Lines (0-based) of the new block's opening and closing fences. */
  blockLine: number;
  blockEndLine: number;
}

export interface OcclusionFromEmbedOptions {
  /** Line (0-based) holding the embed, and the embed's exact text on it. */
  line: number;
  embed: string;
  /** The block's image, e.g. `[[media/heart.png]]`, and the heading text if one is added. */
  image: string;
  title: string;
  /** Heading levels the deck makes cards from; `[0]` is title mode. */
  cardLevels: readonly number[];
}

const HEADING = /^(#{1,6})\s+/;
const FENCE = /^(`{3,}|~{3,})/;

/** Headings outside frontmatter and code fences, as the parser sees them. */
function headings(lines: readonly string[]): { index: number; level: number }[] {
  const found: { index: number; level: number }[] = [];
  let start = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (end > 0) start = end + 1;
  }
  let fenced = false;
  for (let i = start; i < lines.length; i++) {
    if (FENCE.test(lines[i].trim())) {
      fenced = !fenced;
      continue;
    }
    const m = fenced ? null : HEADING.exec(lines[i]);
    if (m) found.push({ index: i, level: m[1].length });
  }
  return found;
}

const isBlank = (line: string | undefined): boolean => (line ?? "").trim() === "";

/**
 * Replaces an image embed with an empty occlusion block. Without a card heading above it, one named `title`
 * is added, after the section's remaining text so that text does not become the new card's back.
 */
export function occlusionFromEmbed(text: string, opts: OcclusionFromEmbedOptions): OcclusionFromEmbed | null {
  const lines = text.split("\n");
  const { line, embed } = opts;
  if (line < 0 || line >= lines.length || !embed || !lines[line].includes(embed)) return null;

  const yaml = OcclusionV2Parser.toYaml({ __v: OCCLUSION_V2_VERSION, image: opts.image, masks: [] });
  const block = ("```decks-occlusion\n" + yaml.replace(/\n$/, "") + "\n```").split("\n");
  const rest = lines[line].replace(embed, "").replace(/\s+$/, "");
  const kept = rest.trim() ? [rest] : [];

  const all = headings(lines);
  const above = all.filter((h) => h.index < line).pop();
  const levels = opts.cardLevels.filter((level) => level > 0);
  if (levels.length === 0 || (above && levels.includes(above.level))) {
    const out = [...lines.slice(0, line), ...kept, ...block, ...lines.slice(line + 1)];
    const blockLine = line + kept.length;
    return { text: out.join("\n"), blockLine, blockEndLine: blockLine + block.length - 1 };
  }

  const next = all.find((h) => h.index > line);
  const end = next ? next.index : lines.length;
  const before = lines.slice(0, line);
  const middle = [...kept, ...lines.slice(line + 1, end)];
  if (isBlank(before[before.length - 1])) while (middle.length > 0 && isBlank(middle[0])) middle.shift();
  const out = [...before, ...middle];
  while (out.length > 0 && isBlank(out[out.length - 1])) out.pop();

  if (out.length > 0) out.push("");
  out.push(`${"#".repeat(Math.min(...levels))} ${opts.title}`, "");
  const blockLine = out.length;
  out.push(...block);
  const tail = lines.slice(end);
  if (tail.length > 0) out.push("", ...tail);
  else if (text.endsWith("\n")) out.push("");
  return { text: out.join("\n"), blockLine, blockEndLine: blockLine + block.length - 1 };
}
