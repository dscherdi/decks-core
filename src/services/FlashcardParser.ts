import { splitTableLine, unescapeTableCell } from "../utils/markdown-table";
import {
  clozeBindingKey,
  extractAnchorTokens,
  extractLineAnchors,
  headerBindingKey,
  isAnchorCommentBody,
  isIdValue,
  occlusionBindingKey,
  questionBindingKey,
  stripAnchorTokens,
  tableBindingKey,
  titleBindingKey,
  titleClozeBindingKey,
  type LineAnchor,
} from "../utils/anchors";
import type { TemplateRow } from "../database/types";
import { hasClozeDeletion, scanClozeDeletions } from "../utils/cloze-scanner";
import { fencedLines, replaceComments } from "../utils/comments";
import {
  inlineScanLines,
  splitInlineCard,
  type InlineCardSplit,
  type InlineDelimiters,
} from "../utils/inline-cards";
import { applyReverseTag } from "../utils/reverse-tag";
import { deckSectionRanges, noteHeadings, type DeckSectionScope } from "../utils/section-decks";
import { TAG_SOURCE } from "../utils/tag-syntax";
import { OcclusionV2Parser } from "./occlusion/OcclusionV2Parser";
import { classifyExamBody } from "./ExamClassifier";

/** How a note is read into cards. */
export interface ParseOptions {
  /** Header level(s) whose sections become cards (1-6), or 0 for title mode. */
  headerLevels: number | number[];
  /** Card front in title mode. */
  fileTitle?: string;
  cloze?: boolean;
  exam?: boolean;
  /** Present only when the profile has inline cards on. */
  inline?: InlineDelimiters;
  /** With a base deck tag, a deck tag on a heading limits the deck to that heading's section. */
  baseTag?: string;
  /** Heading tag, lowercase without `#`, whose section's cards also get a reverse. */
  reverseTag?: string;
}

/** One section that gave inline cards, for the counts shown before a change. */
export interface InlineSectionStat {
  headingLine: number;
  lines: number[];
  cards: ParsedFlashcard[];
}

function toParseOptions(
  levelOrOptions: ParseOptions | number | number[] | undefined,
  fileTitle?: string,
  clozeEnabled = false,
  examEnabled = false
): ParseOptions {
  if (levelOrOptions !== undefined && typeof levelOrOptions === "object" && !Array.isArray(levelOrOptions)) {
    return levelOrOptions;
  }
  return { headerLevels: levelOrOptions ?? 2, fileTitle, cloze: clozeEnabled, exam: examEnabled };
}

export interface ParsedFlashcard {
  front: string;
  back: string;
  notes: string;
  type: "header-paragraph" | "table" | "cloze" | "image-occlusion" | "image-occlusion-v2" | "spatial" | "multiple-choice";
  breadcrumb: string;
  tags: string[];
  isReverse?: boolean;
  clozeText?: string;
  clozeOrder?: number;
  // The deletion's `keyOrder`: ids and position keys derive from it, never what a reviewer sees.
  clozeKeyOrder?: number;
  // Occlusion V2 only: stable mask id (identity for the card's FSRS history)
  // and the resolved image path, both folded into the card id.
  maskId?: string;
  imagePath?: string;
  // Canvas-only: id of the source text node this card came from. The canvas
  // extractor stamps it on each parsed card before the sync pipeline runs.
  sourceNodeId?: string;
  // Canvas spatial cards only: id of the edge that produced this card and the
  // edge label rendered as a hint on the front of the card.
  edgeId?: string;
  hint?: string;
  // Table rows carry their headers/cells/row-tags for render-time template binding.
  templateRow?: TemplateRow;
  // Anchor binding key derived from a dk token / frontmatter id / canvas id,
  // when the source carries one. Used for identity matching, never content.
  anchorKey?: string;
  // Cloze cards: index of this cloze within its own line (binding keys only;
  // clozeOrder stays body-scoped and feeds card ids).
  clozeLineIndex?: number;
  // Cards that arrive already identified (from a .dpkg package): id and
  // content hash are taken as given instead of derived from the content.
  fixedId?: string;
  fixedContentHash?: string;
  // Written on one `Question::Answer` line.
  inline?: boolean;
  // Also makes its reverse: a two-way inline line, or a card under a heading with the reverse tag.
  bidirectional?: boolean;
}

/**
 * FlashcardParser - Consolidated parsing logic for flashcards from markdown content
 * Supports table-based, header-paragraph, and cloze flashcards with configurable header levels
 */
export class FlashcardParser {
  // Pre-compiled regex patterns for better performance
  private static readonly HEADER_REGEX = /^(#{1,6})\s+/;
  private static readonly TABLE_ROW_REGEX = /^\|.*\|$/;
  private static readonly TABLE_SEPARATOR_REGEX = /^\|[\s-]+\|[\s-]+\|(?:[\s-]+\|)?$/;
  private static readonly IMAGE_EMBED_REGEX =
    /^!\[\[[^\]]+\.(png|jpe?g|gif|svg|bmp|webp|avif|heic|heif|tiff?)(\|[^\]]*)?\]\]$|^!\[[^\]]*\]\([^)]+\.(png|jpe?g|gif|svg|bmp|webp|avif|heic|heif|tiff?)(\s+[^)]+)?\)$/i;
  private static readonly NUMBERED_LIST_REGEX = /^\d+\.\s+(.+)$/;
  // Opening/closing fences for a V2 `decks-occlusion` codeblock.
  private static readonly OCCLUSION_FENCE_OPEN_REGEX = /^(`{3,}|~{3,})\s*decks-occlusion\s*$/;
  private static readonly CODE_FENCE_REGEX = /^(`{3,}|~{3,})/;
  private static readonly HEADER_TAG_REGEX = new RegExp(TAG_SOURCE, "gu");

  /**
   * Extract Obsidian-style tags from header text and return cleaned text.
   * - Tags ("#foo") are removed from the returned text.
   * - Returned tags are deduplicated and lowercased for case-insensitive filtering.
   */
  static extractAndStripTags(headerText: string): { cleaned: string; tags: string[] } {
    const tags: string[] = [];
    const cleaned = headerText
      .replace(FlashcardParser.HEADER_TAG_REGEX, (_match, tag: string) => {
        tags.push(tag);
        return " ";
      })
      .replace(/\s+/g, " ")
      .trim();
    const unique = Array.from(new Set(tags.map((t) => t.toLowerCase())));
    return { cleaned, tags: unique };
  }

  /**
   * Extract a header-paragraph card's notes from its body. Notes come from
   * Obsidian comments (`%%…%%`, multi-line, outside code) and/or content after a
   * trailing thematic-break delimiter (`---` / `***` / `___` on its own line,
   * only when non-empty content follows it). Returns the cleaned back text plus
   * the combined notes (empty string when there are none).
   */
  static extractHeaderParagraphNotes(back: string): {
    back: string;
    notes: string;
  } {
    const noteParts: string[] = [];

    // 1. Obsidian comments in the body become notes; anchor tokens (`dk:`
    //    comments) carry identity and are never notes. Code keeps its `%%`.
    let body = replaceComments(back, ({ inner }) => {
      const trimmed = inner.trim();
      if (trimmed && !isAnchorCommentBody(trimmed)) noteParts.push(trimmed);
      return "";
    });

    // 2. A trailing thematic break with content after it splits body / notes.
    const lines = body.split("\n");
    const inCode = fencedLines(lines);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (inCode[i]) continue;
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
        const after = lines.slice(i + 1).join("\n").trim();
        if (after) {
          noteParts.push(after);
          body = lines.slice(0, i).join("\n");
        }
        // Only the last thematic break can act as the delimiter.
        break;
      }
    }

    return { back: body.trim(), notes: noteParts.join("\n\n").trim() };
  }

  /**
   * Flatten and dedupe tags across every header in the stack so descendant cards
   * inherit tags from each ancestor header (and their own header).
   */
  private static collectStackTags(
    headerStack: Array<{ tags: string[] }>
  ): string[] {
    const out: string[] = [];
    for (const h of headerStack) out.push(...h.tags);
    return Array.from(new Set(out));
  }

  /**
   * Pre-pass that extracts every `decks-occlusion` (V2) codeblock from the raw
   * content before the main line loop. Each block produces one card per mask.
   * The block's lines are blanked out (line count preserved) in the returned
   * content so the downstream header/table parser never misreads YAML `|` block
   * scalars or `#` comments as headings/tables.
   *
   * Cards are generated whenever the block sits inside a section header at the
   * configured `headerLevel` (mirrors header-paragraph cards); the block syntax
   * is unambiguous so it does not depend on the cloze setting. Blocks are
   * always stripped so they can't become stray header-paragraph cards.
   */
  private static extractOcclusionV2Blocks(
    content: string,
    levelSet: Set<number>,
    cardHeadingLines: ReadonlySet<number> = new Set()
  ): { cards: ParsedFlashcard[]; cardLines: number[]; maskedContent: string } {
    const lines = content.split("\n");
    const cards: ParsedFlashcard[] = [];
    const cardLines: number[] = [];
    const headerStack: Array<{ text: string; level: number; tags: string[]; line: number }> = [];
    let inFrontmatter = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (i === 0 && trimmed === "---") {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (trimmed === "---") inFrontmatter = false;
        continue;
      }

      const headerMatch = FlashcardParser.HEADER_REGEX.exec(line);
      if (headerMatch) {
        const level = headerMatch[1].length;
        const { cleaned, tags } = FlashcardParser.extractAndStripTags(
          line.replace(/^#{1,6}\s+/, "")
        );
        while (
          headerStack.length > 0 &&
          headerStack[headerStack.length - 1].level >= level
        ) {
          headerStack.pop();
        }
        headerStack.push({ text: cleaned, level, tags, line: i });
        continue;
      }

      if (FlashcardParser.OCCLUSION_FENCE_OPEN_REGEX.test(trimmed)) {
        const start = i;
        const body: string[] = [];
        let end = -1;
        for (let j = i + 1; j < lines.length; j++) {
          if (FlashcardParser.CODE_FENCE_REGEX.test(lines[j].trim())) {
            end = j;
            break;
          }
          body.push(lines[j]);
        }
        // Unterminated fence: treat the rest of the file as the block body.
        if (end === -1) end = lines.length - 1;

        // Only parse when the block sits inside a header configured to be
        // parsed: title mode (0) parses anywhere, otherwise the enclosing
        // section header (stack top) must be at the configured level.
        const top = headerStack[headerStack.length - 1];
        const inConfiguredHeader =
          levelSet.has(0) || (!!top && (levelSet.has(top.level) || cardHeadingLines.has(top.line)));
        if (inConfiguredHeader) {
          const breadcrumb = headerStack.map((h) => h.text).join(" > ");
          const tags = FlashcardParser.collectStackTags(headerStack);
          const blockCards = OcclusionV2Parser.parse(body.join("\n"), breadcrumb, tags);
          cards.push(...blockCards);
          cardLines.push(...blockCards.map(() => start));
        }

        for (let k = start; k <= end; k++) lines[k] = "";
        i = end;
        continue;
      }
    }

    return { cards, cardLines, maskedContent: lines.join("\n") };
  }

  /**
   * Expand a card into cloze cards if cloze markers are found, otherwise return original card.
   * When cloze markers exist, returns N cloze cards (one per highlight) and NO regular card.
   * When no cloze markers exist, returns the original card unchanged.
   */
  private static expandClozes(
    front: string,
    back: string,
    notes: string,
    type: "header-paragraph" | "table",
    breadcrumb: string,
    tags: string[],
    clozeSource: string = back,
    templateRow?: TemplateRow,
    lineTokenIds?: ReadonlyMap<number, string>
  ): ParsedFlashcard[] {
    // Highlights in inline code are skipped: the renderer never masks them, so a
    // card made from one could never be answered.
    const matches = scanClozeDeletions(clozeSource);

    if (matches.length === 0) {
      // No cloze markers → a regular card. For table rows, carry templateRow
      // so tag-bound templates resolve even when the deck has cloze enabled.
      return [{
        front,
        back,
        notes,
        type,
        breadcrumb,
        tags: [...tags],
        ...(templateRow ? { templateRow } : {}),
      }];
    }

    return matches.map((m) => {
      const tokenId = lineTokenIds?.get(m.lineIndex);
      return {
        front,
        back,
        notes,
        type: "cloze" as const,
        breadcrumb,
        tags: [...tags],
        clozeText: m.text,
        clozeOrder: m.order,
        clozeKeyOrder: m.keyOrder,
        clozeLineIndex: m.indexInLine,
        ...(tokenId ? { anchorKey: clozeBindingKey(tokenId, m.indexInLine) } : {}),
        ...(templateRow ? { templateRow } : {}),
      };
    });
  }

  /**
   * Parse flashcards from content. Takes `ParseOptions`, or the older positional
   * `(headerLevel, fileTitle, clozeEnabled, examEnabled)` form.
   */
  static parseFlashcardsFromContent(content: string, options: ParseOptions): ParsedFlashcard[];
  static parseFlashcardsFromContent(
    content: string,
    headerLevel?: number | number[],
    fileTitle?: string,
    clozeEnabled?: boolean,
    examEnabled?: boolean
  ): ParsedFlashcard[];
  static parseFlashcardsFromContent(
    content: string,
    levelOrOptions?: ParseOptions | number | number[],
    fileTitle?: string,
    clozeEnabled = false,
    examEnabled = false
  ): ParsedFlashcard[] {
    return FlashcardParser.parseNote(
      content,
      toParseOptions(levelOrOptions, fileTitle, clozeEnabled, examEnabled)
    ).cards;
  }

  /** The same cards, sorted by the line each starts on; occlusion blocks sit where they are in the note. */
  static parseInNoteOrder(content: string, options: ParseOptions): ParsedFlashcard[];
  static parseInNoteOrder(
    content: string,
    headerLevel?: number | number[],
    fileTitle?: string,
    clozeEnabled?: boolean,
    examEnabled?: boolean
  ): ParsedFlashcard[];
  static parseInNoteOrder(
    content: string,
    levelOrOptions?: ParseOptions | number | number[],
    fileTitle?: string,
    clozeEnabled = false,
    examEnabled = false
  ): ParsedFlashcard[] {
    const { cards, lines } = FlashcardParser.parseNote(
      content,
      toParseOptions(levelOrOptions, fileTitle, clozeEnabled, examEnabled)
    );
    return cards
      .map((card, index) => ({ card, line: lines[index], index }))
      .sort((a, b) => a.line - b.line || a.index - b.index)
      .map(({ card }) => card);
  }

  /** Cards in parse order (occlusion blocks first), each with the note line it starts on. */
  static parseWithLines(content: string, options: ParseOptions): { cards: ParsedFlashcard[]; lines: number[] };
  static parseWithLines(
    content: string,
    headerLevel: number | number[],
    fileTitle: string | undefined,
    clozeEnabled: boolean,
    examEnabled: boolean
  ): { cards: ParsedFlashcard[]; lines: number[] };
  static parseWithLines(
    content: string,
    levelOrOptions: ParseOptions | number | number[],
    fileTitle?: string,
    clozeEnabled = false,
    examEnabled = false
  ): { cards: ParsedFlashcard[]; lines: number[] } {
    return FlashcardParser.parseNote(content, toParseOptions(levelOrOptions, fileTitle, clozeEnabled, examEnabled));
  }

  /** The sections that give inline cards under `options`, each with its cards and their lines. */
  static inlineSections(content: string, options: ParseOptions): InlineSectionStat[] {
    const stats: InlineSectionStat[] = [];
    FlashcardParser.parseNote(content, options, stats);
    return stats;
  }

  /** The deck headings' scope for `options`, or null when the note isn't limited to sections. */
  static deckScope(content: string, options: ParseOptions): DeckSectionScope | null {
    if (!options.baseTag) return null;
    const lines = content.split("\n");
    const levels = Array.isArray(options.headerLevels) ? options.headerLevels : [options.headerLevels];
    const keeps = options.exam
      ? FlashcardParser.exerciseSubHeadings(lines, new Set(levels))
      : new Set<number>();
    return deckSectionRanges(lines, options.baseTag, { levels, keepsBody: (line) => keeps.has(line) });
  }

  /**
   * The note as a deck sees it: lines outside its deck sections blanked (line numbers kept).
   * Headings stay so breadcrumbs keep their ancestors; title mode blanks them too.
   */
  static scopedContent(content: string, options: ParseOptions): string {
    const scope = FlashcardParser.deckScope(content, options);
    if (!scope) return content;
    const levels = Array.isArray(options.headerLevels) ? options.headerLevels : [options.headerLevels];
    return FlashcardParser.applyScope(content, scope, !levels.includes(0));
  }

  private static applyScope(content: string, scope: DeckSectionScope, keepHeadings: boolean): string {
    const lines = content.split("\n");
    const headingLines = keepHeadings ? new Set(noteHeadings(lines).map((h) => h.line)) : new Set<number>();
    let frontmatterEnd = -1;
    if (lines[0]?.trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
          frontmatterEnd = i;
          break;
        }
      }
    }
    return lines
      .map((line, i) => (scope.inScope[i] || i <= frontmatterEnd || headingLines.has(i) ? line : ""))
      .join("\n");
  }

  private static parseNote(
    content: string,
    options: ParseOptions,
    stats?: InlineSectionStat[]
  ): { cards: ParsedFlashcard[]; lines: number[] } {
    const parsed = FlashcardParser.readNote(content, options, stats);
    applyReverseTag(parsed.cards, options.reverseTag);
    return parsed;
  }

  private static readNote(
    content: string,
    options: ParseOptions,
    stats?: InlineSectionStat[]
  ): { cards: ParsedFlashcard[]; lines: number[] } {
    const levelSet = new Set(
      Array.isArray(options.headerLevels) ? options.headerLevels : [options.headerLevels]
    );
    const fileTitle = options.fileTitle;
    const clozeEnabled = options.cloze === true;
    const examEnabled = options.exam === true;
    const inline = options.inline;

    const scope = FlashcardParser.deckScope(content, options);
    if (scope) content = FlashcardParser.applyScope(content, scope, true);
    const cardHeadingLines = scope?.cardHeadingLines ?? new Set<number>();
    const deckHeadingLines = scope?.deckHeadingLines ?? new Set<number>();
    const isCardHeading = (level: number, line: number): boolean =>
      levelSet.has(level) || cardHeadingLines.has(line);

    // Pre-pass: pull out V2 occlusion codeblocks and strip them from the
    // content so they never reach the header/table parser below.
    const occlusion = FlashcardParser.extractOcclusionV2Blocks(content, levelSet, cardHeadingLines);
    content = occlusion.maskedContent;
    const occlusionCards = occlusion.cards;

    if (levelSet.has(0)) {
      if (inline) {
        const found = FlashcardParser.wholeTextInlineCards(content, inline, clozeEnabled, true);
        if (found.cards.length > 0) {
          stats?.push({ headingLine: 0, lines: found.lines, cards: found.cards });
          return {
            cards: [...occlusionCards, ...found.cards],
            lines: [...occlusion.cardLines, ...found.lines],
          };
        }
      }
      if (!fileTitle) return { cards: occlusionCards, lines: occlusion.cardLines };
      // The note card's back is the deck sections' text alone.
      if (scope) content = FlashcardParser.applyScope(content, scope, false);
      const view = FlashcardParser.titleBodyView(content);
      const back = view.back;
      const titleId = FlashcardParser.extractDecksId(content);
      // A body token carries its ids, so it wins over `decks-id`, whose ids live in bindings.
      const headerKey = view.headerTokenId
        ? headerBindingKey(view.headerTokenId)
        : titleId
        ? titleBindingKey(titleId)
        : undefined;
      if (clozeEnabled) {
        const cards = FlashcardParser.expandClozes(
          fileTitle, back, "", "header-paragraph", "", [], back, undefined, view.clozeLineTokens
        );
        for (const card of cards) {
          if (card.type !== "cloze") {
            if (headerKey) card.anchorKey = headerKey;
          } else if (!card.anchorKey && titleId && card.clozeKeyOrder !== undefined) {
            card.anchorKey = titleClozeBindingKey(titleId, card.clozeKeyOrder);
          }
        }
        return { cards: [...occlusionCards, ...cards], lines: [...occlusion.cardLines, ...cards.map(() => 0)] };
      }
      return {
        cards: [
          ...occlusionCards,
          {
            front: fileTitle,
            back,
            notes: "",
            type: "header-paragraph",
            breadcrumb: "",
            tags: [],
            ...(headerKey ? { anchorKey: headerKey } : {}),
          },
        ],
        lines: [...occlusion.cardLines, 0],
      };
    }

    const lines = content.split("\n");
    const flashcards: ParsedFlashcard[] = [...occlusionCards];
    const cardLines: number[] = [...occlusion.cardLines];
    const placeNewCardsAt = (line: number): void => {
      while (cardLines.length < flashcards.length) cardLines.push(line);
    };

    // Single pass through lines for both table and header parsing
    let inTable = false;
    let tableRowCount = 0;
    let currentTableHeaders: string[] = [];
    let currentHeader: { text: string; level: number; tags: string[] } | null = null;
    let currentHeaderLine = 0;
    let currentContent: string[] = [];
    let currentContentLines: number[] = [];
    let inFrontmatter = false;
    let skipNextParagraph = false;
    let inCodeBlock = false;
    // Precomputed per-section: true when the current header's section contains a
    // table and no other prose (in any order). Tables only become row-cards when
    // this holds; a mixed section becomes one header-paragraph card instead.
    let sectionIsTableOnly = false;

    // Header stack for breadcrumb tracking (text is already tag-stripped)
    const headerStack: Array<{ text: string; level: number; tags: string[] }> = [];
    // Exam decks: deeper headings that are an exercise's questions stay in its card.
    const subQuestionLines = examEnabled
      ? FlashcardParser.exerciseSubHeadings(lines, levelSet)
      : new Set<number>();

    const pushContent = (line: string, index: number): void => {
      currentContent.push(line);
      currentContentLines.push(index);
    };

    // A section with any inline card yields only those; otherwise it parses as before.
    const finalize = (): void => {
      // Breadcrumb excludes the card's own header (last stack item)
      const breadcrumb = headerStack
        .slice(0, -1)
        .map((h) => h.text)
        .join(" > ");
      const stackTags = FlashcardParser.collectStackTags(headerStack);
      const isCard = !!currentHeader && isCardHeading(currentHeader.level, currentHeaderLine);
      if (currentHeader && isCard && inline) {
        const crumb = headerStack.map((h) => h.text).join(" > ");
        const found = FlashcardParser.sectionInlineCards(
          currentContent, currentContentLines, inline, clozeEnabled, crumb, stackTags
        );
        if (found.cards.length > 0) {
          flashcards.push(...found.cards);
          cardLines.push(...found.lines);
          stats?.push({ headingLine: currentHeaderLine, lines: found.lines, cards: found.cards });
          return;
        }
      }
      FlashcardParser.finalizeCurrentHeader(
        currentHeader,
        currentContent,
        flashcards,
        isCard,
        breadcrumb,
        stackTags,
        clozeEnabled,
        examEnabled
      );
      placeNewCardsAt(currentHeaderLine);
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmedLine = line.trim();

      // Handle frontmatter
      if (i === 0 && trimmedLine === "---") {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (trimmedLine === "---") {
          inFrontmatter = false;
        }
        continue;
      }

      // Fenced code blocks are literal: a `## x` or `| a | b |` inside a fence is
      // content, not a header/table. Toggle on the fence line and keep every line
      // (including the fences) as part of the current section's body.
      if (FlashcardParser.CODE_FENCE_REGEX.test(trimmedLine)) {
        inCodeBlock = !inCodeBlock;
        if (currentHeader) pushContent(line, i);
        continue;
      }
      if (inCodeBlock) {
        if (currentHeader) {
          if (trimmedLine === "" && currentContent.length === 0) continue;
          pushContent(line, i);
        }
        continue;
      }

      // Check for table rows
      if (FlashcardParser.TABLE_ROW_REGEX.test(trimmedLine)) {
        // Only parse the table into row-cards when it is the sole content of a
        // correctly-levelled section (no other prose, in any order).
        if (
          currentHeader &&
          isCardHeading(currentHeader.level, currentHeaderLine) &&
          sectionIsTableOnly
        ) {
          if (!inTable) {
            inTable = true;
            tableRowCount = 0;
            currentTableHeaders = [];
          }

          tableRowCount++;

          // Capture the header row (row 1) for named-column template merges;
          // skip it and the separator (row 2) from card generation.
          if (tableRowCount === 1) {
            currentTableHeaders = splitTableLine(trimmedLine.slice(1, -1)).map(
              (cell) => unescapeTableCell(stripAnchorTokens(cell).trim()),
            );
            continue;
          }
          if (tableRowCount === 2) {
            continue;
          }

          // Parse table row. Pipes preceded by a backslash are treated as
          // literal cell content (`\|` → `|`); `<br>` is treated as a newline.
          // Anchor tokens are extracted (the first t-role token in any cell
          // carries the row's identity) and stripped before cell processing.
          let rowTokenId: string | undefined;
          const cells = splitTableLine(trimmedLine.slice(1, -1)).map(
            (cell) => {
              const { cleaned, tokens } = extractAnchorTokens(cell);
              if (!rowTokenId) {
                rowTokenId = tokens.find((t) => t.role === "t")?.id;
              }
              return unescapeTableCell(cleaned.trim());
            },
          );

          if (cells.length >= 1 && cells[0]) {
            const back = cells[1] ?? "";
            const breadcrumb = headerStack.map((h) => h.text).join(" > ");
            const rowNotes = cells.length >= 3 ? (cells[2] || "") : "";
            const rowTags = FlashcardParser.collectStackTags(headerStack);
            const frontIsCloze = clozeEnabled && hasClozeDeletion(cells[0]);

            // Capture row data so a tag-bound template can merge it at render
            // time (binding tags come from the header).
            const templateRow = {
              headers: currentTableHeaders,
              cells,
            };
            const rowCards: ParsedFlashcard[] = [];
            if (frontIsCloze) {
              // The cloze lives in the front cell → a front-only cloze (blanked on
              // the front). Other columns stay available to a bound template; the
              // row still carries templateRow so the template can render them.
              rowCards.push(
                ...FlashcardParser.expandClozes(
                  cells[0], "", rowNotes, "table", breadcrumb, rowTags, cells[0], templateRow
                )
              );
            } else if (back.length > 0) {
              // Standard 2-column row (front + back; the back may hold a cloze).
              if (clozeEnabled) {
                rowCards.push(
                  ...FlashcardParser.expandClozes(
                    cells[0], back, rowNotes, "table", breadcrumb, rowTags, back, templateRow
                  )
                );
              } else {
                rowCards.push({
                  front: cells[0], back, notes: rowNotes, type: "table", breadcrumb, tags: rowTags,
                  templateRow,
                });
              }
            }
            // else: a non-cloze row with no back is an incomplete row — ignore.
            if (rowTokenId) {
              for (const rowCard of rowCards) {
                rowCard.anchorKey =
                  rowCard.type === "cloze" && rowCard.clozeKeyOrder !== undefined
                    ? tableBindingKey(rowTokenId, rowCard.clozeKeyOrder)
                    : tableBindingKey(rowTokenId);
              }
            }
            flashcards.push(...rowCards);
            placeNewCardsAt(i);
          }
        } else {
          // Table under wrong header level or has non-table content - treat as regular content
          if (inTable) {
            inTable = false;
            tableRowCount = 0;
          }
          if (currentHeader) {
            // Skip empty lines at the beginning of content
            if (trimmedLine === "" && currentContent.length === 0) {
              continue;
            }
            pushContent(line, i);
          }
        }
      } else {
        // Not a table row, end table processing
        if (inTable) {
          inTable = false;
          tableRowCount = 0;
        }

        // Check for headers
        const headerMatch = subQuestionLines.has(i)
          ? null
          : FlashcardParser.HEADER_REGEX.exec(line);
        if (headerMatch) {
          const currentHeaderLevel = headerMatch[1].length;
          const rawHeaderText = stripAnchorTokens(
            line.replace(/^#{1,6}\s+/, "")
          );
          const { cleaned: headerText, tags: headerTags } =
            FlashcardParser.extractAndStripTags(rawHeaderText);

          // Check for title headers to skip; a deck heading is never one.
          if (
            line.match(/^#\s+/) &&
            line.toLowerCase().includes("flashcard") &&
            !deckHeadingLines.has(i)
          ) {
            skipNextParagraph = true;
            finalize();
            currentHeader = null;
            currentContent = [];
            currentContentLines = [];
            sectionIsTableOnly = false;
            // Update header stack for H1 flashcard title
            while (
              headerStack.length > 0 &&
              headerStack[headerStack.length - 1].level >= currentHeaderLevel
            ) {
              headerStack.pop();
            }
            headerStack.push({ text: headerText, level: currentHeaderLevel, tags: headerTags });
            continue;
          }

          // Finalize previous header
          finalize();

          // Update header stack: pop all headers at same or deeper level
          while (
            headerStack.length > 0 &&
            headerStack[headerStack.length - 1].level >= currentHeaderLevel
          ) {
            headerStack.pop();
          }
          // Push current header onto stack (text is tag-stripped)
          headerStack.push({ text: headerText, level: currentHeaderLevel, tags: headerTags });

          // Start new header (text holds the original line for downstream front-text extraction)
          currentHeader = {
            text: line,
            level: currentHeaderLevel,
            tags: headerTags,
          };
          currentHeaderLine = i;
          currentContent = [];
          currentContentLines = [];
          sectionIsTableOnly = FlashcardParser.isSectionTableOnly(lines, i + 1, subQuestionLines, inline);
          skipNextParagraph = false;
        } else if (skipNextParagraph) {
          if (trimmedLine === "") {
            skipNextParagraph = false;
          }
        } else if (currentHeader) {
          // Skip empty lines at the beginning of content
          if (trimmedLine === "" && currentContent.length === 0) {
            continue;
          }
          pushContent(line, i);
        }
      }
    }

    // Finalize last header (exclude card's own header from breadcrumb)
    finalize();

    return { cards: flashcards, lines: cardLines };
  }

  /** Cards from one inline line; ids derive as for table rows, and a `t` token binds them. */
  private static inlineLineCards(
    split: InlineCardSplit,
    tokenId: string | undefined,
    clozeEnabled: boolean,
    breadcrumb: string,
    stackTags: string[]
  ): ParsedFlashcard[] {
    const tags = Array.from(new Set([...stackTags, ...split.tags]));
    let cards: ParsedFlashcard[];
    if (clozeEnabled && hasClozeDeletion(split.front)) {
      cards = FlashcardParser.expandClozes(split.front, "", split.notes, "table", breadcrumb, tags, split.front);
    } else if (clozeEnabled) {
      cards = FlashcardParser.expandClozes(split.front, split.back, split.notes, "table", breadcrumb, tags, split.back);
    } else {
      cards = [{ front: split.front, back: split.back, notes: split.notes, type: "table", breadcrumb, tags }];
    }
    for (const card of cards) {
      card.inline = true;
      if (split.bidirectional && card.type !== "cloze") card.bidirectional = true;
      if (tokenId) {
        card.anchorKey =
          card.type === "cloze" && card.clozeKeyOrder !== undefined
            ? tableBindingKey(tokenId, card.clozeKeyOrder)
            : tableBindingKey(tokenId);
      }
    }
    return cards;
  }

  /** The first `t` token on a line, which names the line's cards. */
  private static lineTokenId(line: string): string | undefined {
    return extractAnchorTokens(line).tokens.find((t) => t.role === "t")?.id;
  }

  /** Inline cards in one section's body lines, each with its note line. */
  private static sectionInlineCards(
    body: string[],
    bodyLines: number[],
    inline: InlineDelimiters,
    clozeEnabled: boolean,
    breadcrumb: string,
    stackTags: string[]
  ): { cards: ParsedFlashcard[]; lines: number[] } {
    const cards: ParsedFlashcard[] = [];
    const lines: number[] = [];
    const scan = inlineScanLines(body);
    for (let k = 0; k < body.length; k++) {
      if (!scan[k]) continue;
      const split = splitInlineCard(body[k], inline);
      if (!split) continue;
      const found = FlashcardParser.inlineLineCards(
        split, FlashcardParser.lineTokenId(body[k]), clozeEnabled, breadcrumb, stackTags
      );
      cards.push(...found);
      lines.push(...found.map(() => bodyLines[k]));
    }
    return { cards, lines };
  }

  /**
   * Inline cards anywhere in a text that is one section (a title-mode note, a canvas
   * node); each card's breadcrumb is the headings above it.
   */
  static wholeTextInlineCards(
    text: string,
    inline: InlineDelimiters,
    clozeEnabled: boolean,
    hasFrontmatter: boolean
  ): { cards: ParsedFlashcard[]; lines: number[] } {
    const all = text.split("\n");
    const scan = inlineScanLines(all, { frontmatter: hasFrontmatter });
    const headings = new Map(noteHeadings(all).map((h) => [h.line, h.level]));
    const stack: Array<{ text: string; level: number; tags: string[] }> = [];
    const cards: ParsedFlashcard[] = [];
    const lines: number[] = [];
    for (let i = 0; i < all.length; i++) {
      const level = headings.get(i);
      if (level !== undefined) {
        const { cleaned, tags } = FlashcardParser.extractAndStripTags(
          stripAnchorTokens(all[i].replace(/^#{1,6}\s+/, ""))
        );
        while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
        stack.push({ text: cleaned, level, tags });
        continue;
      }
      if (!scan[i]) continue;
      const split = splitInlineCard(all[i], inline);
      if (!split) continue;
      const found = FlashcardParser.inlineLineCards(
        split,
        FlashcardParser.lineTokenId(all[i]),
        clozeEnabled,
        stack.map((h) => h.text).join(" > "),
        FlashcardParser.collectStackTags(stack)
      );
      cards.push(...found);
      lines.push(...found.map(() => i));
    }
    return { cards, lines };
  }

  /**
   * A title-mode note as the parser reads it: the back, plus the id-carrying tokens
   * in its body (`h` for the note, `c` per cloze line, keyed by line of the back).
   */
  static titleBodyView(content: string): {
    bodyStart: number;
    leading: number;
    back: string;
    headerTokenId?: string;
    clozeLineTokens: Map<number, string>;
  } {
    const lines = content.split("\n");
    let bodyStart = 0;
    if (lines[0]?.trim() === "---") {
      const end = lines.indexOf("---", 1);
      if (end !== -1) bodyStart = end + 1;
    }
    const { lines: stripped, anchors } = extractLineAnchors(lines.slice(bodyStart));
    const back = stripped.join("\n").trim();
    let leading = 0;
    while (leading < stripped.length && stripped[leading].trim() === "") leading++;
    const backLines = back.split("\n");
    const clozeLineTokens = new Map<number, string>();
    let headerTokenId: string | undefined;
    // Minted values never meant anything in title mode, so only id-carrying ones count.
    for (const anchor of anchors) {
      if (!isIdValue(anchor.id)) continue;
      if (anchor.role === "h" && headerTokenId === undefined) headerTokenId = anchor.id;
      const backLine = anchor.lineIndex - leading;
      if (anchor.role === "c" && stripped[anchor.lineIndex] === backLines[backLine]) {
        clozeLineTokens.set(backLine, anchor.id);
      }
    }
    return { bodyStart, leading, back, headerTokenId, clozeLineTokens };
  }

  /** Whether body line `index` reaches the cloze source unchanged, so a `c` token on it counts. */
  static clozeLineSurvives(
    strippedLines: string[],
    cleanBackLines: string[],
    index: number
  ): boolean {
    if (index >= cleanBackLines.length || index >= strippedLines.length) return false;
    return strippedLines[index].replace(/%%(?:(?!%%).)*%%/g, "") === cleanBackLines[index];
  }

  /** Read the `decks-id` frontmatter property (title-mode card identity). */
  private static extractDecksId(content: string): string | null {
    const lines = content.split("\n");
    if (lines[0]?.trim() !== "---") return null;
    const end = lines.indexOf("---", 1);
    if (end === -1) return null;
    for (let i = 1; i < end; i++) {
      const match = /^decks-id:\s*("?)([A-Za-z0-9_-]+)\1\s*$/.exec(lines[i]);
      if (match) return match[2];
    }
    return null;
  }

  /**
   * Expand an image occlusion block into one card per numbered list item.
   * Each list item becomes one card regardless of how many ==cloze== markers it contains.
   * Items without ==cloze== markers use the full item text as the cloze text.
   */
  private static expandImageOcclusion(
    imageEmbed: string,
    back: string,
    listItems: string[],
    breadcrumb: string,
    tags: string[],
    itemAnchorIds?: (string | undefined)[]
  ): ParsedFlashcard[] {
    const cards: ParsedFlashcard[] = [];
    let order = 0;

    for (const item of listItems) {
      const trimmed = item.trim();
      if (!trimmed) continue;

      const clozeText = trimmed.replace(/==((?:(?!==).)+)==/g, "$1");
      const anchorId = itemAnchorIds?.[order];
      cards.push({
        front: imageEmbed,
        back,
        notes: "",
        type: "image-occlusion",
        breadcrumb,
        tags: [...tags],
        clozeText,
        clozeOrder: order,
        ...(anchorId ? { anchorKey: occlusionBindingKey(anchorId) } : {}),
      });
      order++;
    }

    return cards;
  }

  /**
   * Detect if content is an image occlusion block:
   * first non-empty line is an image embed, remaining non-empty lines are a numbered list.
   * Returns the image embed and list item texts, or null if not matched.
   */
  private static detectImageOcclusion(
    contentLines: string[]
  ): { imageEmbed: string; listItems: string[] } | null {
    const nonEmptyLines = contentLines
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (nonEmptyLines.length < 2) return null;

    if (!FlashcardParser.IMAGE_EMBED_REGEX.test(nonEmptyLines[0])) return null;

    const listItems: string[] = [];
    for (let i = 1; i < nonEmptyLines.length; i++) {
      const match = FlashcardParser.NUMBERED_LIST_REGEX.exec(nonEmptyLines[i]);
      if (!match) return null;
      listItems.push(match[1]);
    }

    return { imageEmbed: nonEmptyLines[0], listItems };
  }

  /**
   * Lines of headings below a card heading (and not themselves a card level)
   * whose section reads as an exercise with those headings as its questions.
   */
  private static exerciseSubHeadings(lines: string[], levelSet: Set<number>): Set<number> {
    const found = new Set<number>();
    const headings: Array<{ index: number; level: number }> = [];
    let inFrontmatter = false;
    let inCodeBlock = false;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (i === 0 && trimmed === "---") {
        inFrontmatter = true;
        continue;
      }
      if (inFrontmatter) {
        if (trimmed === "---") inFrontmatter = false;
        continue;
      }
      if (FlashcardParser.CODE_FENCE_REGEX.test(trimmed)) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;
      const match = FlashcardParser.HEADER_REGEX.exec(lines[i]);
      if (match) headings.push({ index: i, level: match[1].length });
    }
    headings.forEach((card, n) => {
      if (!levelSet.has(card.level)) return;
      const subs: number[] = [];
      let end = lines.length;
      for (const next of headings.slice(n + 1)) {
        if (next.level <= card.level || levelSet.has(next.level)) {
          end = next.index;
          break;
        }
        subs.push(next.index);
      }
      if (subs.length === 0) return;
      const { lines: body } = extractLineAnchors(lines.slice(card.index + 1, end));
      if (classifyExamBody(body.join("\n").trim()).kind === "exercise") {
        for (const index of subs) found.add(index);
      }
    });
    return found;
  }

  /**
   * Helper to finalize current header flashcard
   */
  /**
   * Scan a header section (from `startIndex` up to the next real header or EOF,
   * respecting code fences) and decide whether it is a pure table section: it
   * contains at least one table row and no other prose. Blank lines and lone
   * thematic-break lines (`---`/`***`/`___`) are ignored; a fenced code block
   * counts as prose (so a fenced table never becomes row-cards).
   */
  private static isSectionTableOnly(
    lines: string[],
    startIndex: number,
    subQuestionLines: ReadonlySet<number> = new Set(),
    inline?: InlineDelimiters
  ): boolean {
    let sawTable = false;
    let sawProse = false;
    let inCodeBlock = false;
    for (let i = startIndex; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (FlashcardParser.CODE_FENCE_REGEX.test(trimmed)) {
        inCodeBlock = !inCodeBlock;
        sawProse = true;
        continue;
      }
      if (inCodeBlock) {
        if (trimmed !== "") sawProse = true;
        continue;
      }
      if (subQuestionLines.has(i)) {
        sawProse = true;
        continue;
      }
      if (FlashcardParser.HEADER_REGEX.test(lines[i])) break;
      if (trimmed === "") continue;
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;
      if (FlashcardParser.TABLE_ROW_REGEX.test(trimmed)) {
        sawTable = true;
      } else if (inline && splitInlineCard(lines[i], inline)) {
        // Inline cards are not the heading card's prose.
      } else {
        sawProse = true;
      }
    }
    return sawTable && !sawProse;
  }

  private static finalizeCurrentHeader(
    currentHeader: { text: string; level: number; tags: string[] } | null,
    currentContent: string[],
    flashcards: ParsedFlashcard[],
    isCard: boolean,
    breadcrumb: string,
    stackTags: string[],
    clozeEnabled = false,
    examEnabled = false
  ): void {
    if (currentHeader && currentContent.length > 0 && isCard) {
      // Anchor tokens are identity markers, not content: strip them before
      // any body processing so tokened and clean sources parse identically.
      const { lines: cleanContent, anchors } = extractLineAnchors(currentContent);

      // A header section whose only content is blank lines or a thematic break
      // (e.g. a trailing `---` separator left after its table) is not a real card.
      const hasRealContent = cleanContent.some((line) => {
        const t = line.trim();
        return t !== "" && !/^(-{3,}|\*{3,}|_{3,})$/.test(t);
      });
      if (!hasRealContent) return;

      const rawFront = stripAnchorTokens(
        currentHeader.text.replace(/^#{1,6}\s+/, "")
      );
      const { cleaned: front } = FlashcardParser.extractAndStripTags(rawFront);
      const back = cleanContent.join("\n").trim();
      const tags = [...stackTags];

      // Image occlusion syntax is unambiguous, so it parses regardless of
      // the cloze setting.
      const imageOcclusion = FlashcardParser.detectImageOcclusion(cleanContent);
      if (imageOcclusion) {
        // Map o-role anchors to item ordinals: every numbered non-empty line
        // is an item, in document order (detectImageOcclusion guarantees it).
        const anchorByLine = new Map<number, string>();
        for (const anchor of anchors) {
          if (anchor.role === "o") anchorByLine.set(anchor.lineIndex, anchor.id);
        }
        const itemAnchorIds: (string | undefined)[] = [];
        for (let li = 0; li < cleanContent.length; li++) {
          const trimmed = cleanContent[li].trim();
          if (trimmed === "") continue;
          if (FlashcardParser.NUMBERED_LIST_REGEX.test(trimmed)) {
            itemAnchorIds.push(anchorByLine.get(li));
          }
        }
        const backWithoutImage = cleanContent
          .filter((l) => l.trim() !== imageOcclusion.imageEmbed)
          .join("\n")
          .trim();
        const imageOcclusionBreadcrumb = breadcrumb
          ? `${breadcrumb} > ${front}`
          : front;
        const expanded = FlashcardParser.expandImageOcclusion(
          imageOcclusion.imageEmbed, backWithoutImage, imageOcclusion.listItems, imageOcclusionBreadcrumb, tags, itemAnchorIds
        );
        flashcards.push(...expanded);
        return;
      }

      const headerAnchor = anchors.find((a) => a.role === "h");
      const headerKey = headerAnchor
        ? headerBindingKey(headerAnchor.id)
        : undefined;

      // An exercise keeps its comments in the body: each one below a checklist
      // is that question's note.
      const asExercise = examEnabled ? classifyExamBody(back) : null;
      if (asExercise?.kind === "exercise") {
        const questionAnchor = anchors.find((a) => a.role === "q");
        flashcards.push({
          front,
          back,
          notes: asExercise.notes,
          type: "multiple-choice",
          breadcrumb,
          tags,
          ...(questionAnchor
            ? { anchorKey: questionBindingKey(questionAnchor.id) }
            : {}),
        });
        return;
      }

      const { back: cleanBack, notes } =
        FlashcardParser.extractHeaderParagraphNotes(back);

      // Task-list question rule: a body classifying as a valid question wins
      // outright over cloze/plain. Invalid or plain bodies fall through to the
      // existing paths unchanged (no silent question creation, no data loss).
      // The back stays byte-identical to the header-paragraph fallback so a
      // type flip between mixed plugin versions only flaps the type column.
      // Role separation: a question adopts only its own q token; the dormant
      // h token stays inert for it (and vice versa).
      if (examEnabled && classifyExamBody(cleanBack).kind === "mcq") {
        const questionAnchor = anchors.find((a) => a.role === "q");
        flashcards.push({
          front,
          back: cleanBack,
          notes,
          type: "multiple-choice",
          breadcrumb,
          tags,
          ...(questionAnchor
            ? { anchorKey: questionBindingKey(questionAnchor.id) }
            : {}),
        });
        return;
      }

      if (clozeEnabled) {
        const lineTokenIds = FlashcardParser.clozeLineTokenMap(
          cleanContent,
          anchors,
          cleanBack
        );
        const expanded = FlashcardParser.expandClozes(
          front, cleanBack, notes, "header-paragraph", breadcrumb, tags,
          cleanBack, undefined, lineTokenIds
        );
        if (headerKey) {
          for (const card of expanded) {
            if (card.type === "header-paragraph") card.anchorKey = headerKey;
          }
        }
        flashcards.push(...expanded);
      } else {
        flashcards.push({
          front,
          back: cleanBack,
          notes,
          type: "header-paragraph",
          breadcrumb,
          tags,
          ...(headerKey ? { anchorKey: headerKey } : {}),
        });
      }
    }
  }

  /**
   * Map `c`-role anchors onto the final cloze source's line indices. Notes
   * extraction can reshape the body (multi-line comments, trailing notes), so
   * each entry is kept only when its line provably survived unchanged —
   * anything else drops the entry and the cloze falls back to content
   * identity.
   */
  private static clozeLineTokenMap(
    strippedLines: string[],
    anchors: LineAnchor[],
    cleanBack: string
  ): Map<number, string> {
    const map = new Map<number, string>();
    const clozeAnchors = anchors.filter((a) => a.role === "c");
    if (clozeAnchors.length === 0) return map;
    const cleanLines = cleanBack.split("\n");
    for (const anchor of clozeAnchors) {
      if (!FlashcardParser.clozeLineSurvives(strippedLines, cleanLines, anchor.lineIndex)) {
        continue;
      }
      map.set(anchor.lineIndex, anchor.id);
    }
    return map;
  }
}
