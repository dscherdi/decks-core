/** A notebook: its sources, the Studio actions run in it, and how the turn log reads as sets and chat. */

import type {
  AiNotebookSource,
  AiQuestionSection,
  AiSession,
  AiSourceKind,
  AiTurnAction,
} from "../../database/types";
import { isChatOrigin, type CardOrigin } from "./fixes";
import { I18n } from "../../i18n/I18n";
import type { ChatRead } from "./chat-reading";
import { formatPageList } from "./coverage";
import { joinedNames, readCardsLabel } from "./deck-source";
import { scenarioSizes } from "./exam-blueprint";
import type { GenerationForm } from "./generation-prompt";
import { supersededIds, type ThreadBlock } from "./thread";

// --- Sources ---------------------------------------------------------------

/** The key a source's cards and concepts are filed under. */
export function sourceKeyFor(kind: AiSourceKind, ref: string, hash: string | null): string {
  if (kind === "pdf" && hash) return hash;
  if (kind === "photos") return `photos:${hash ?? ref}`;
  // A deck's own key is its scope, which the ref (its name) does not hold.
  if (kind === "deck") return hash ?? ref;
  return `note:${ref}`;
}

/** A notebook's sources: the stored list, or the one source a session had before notebooks. */
export function notebookSources(
  session: Pick<AiSession, "notebook" | "sourceKind" | "sourceRef" | "sourceHash" | "selectedIds" | "created">,
): AiNotebookSource[] {
  if (session.notebook && session.notebook.sources.length > 0) return session.notebook.sources;
  if (!session.sourceRef) return [];
  return [
    {
      key: sourceKeyFor(session.sourceKind, session.sourceRef, session.sourceHash),
      kind: session.sourceKind,
      ref: session.sourceRef,
      hash: session.sourceHash,
      selectedIds: session.selectedIds,
      ticked: true,
      added: session.created,
    },
  ];
}

/** The columns older builds read: the first source, or an empty one. */
export function primarySourceColumns(
  sources: readonly AiNotebookSource[],
): Pick<AiSession, "sourceKind" | "sourceRef" | "sourceHash" | "selectedIds"> {
  const first = sources[0];
  if (!first) return { sourceKind: "note", sourceRef: "", sourceHash: null, selectedIds: [] };
  return { sourceKind: first.kind, sourceRef: first.ref, sourceHash: first.hash, selectedIds: first.selectedIds };
}

/** Whether a source is a deck, which the chat reads and Studio does not make cards from. */
export function isDeckSource(source: Pick<AiNotebookSource, "kind">): boolean {
  return source.kind === "deck";
}

/** A deck as a source: the scope it was picked by, and its name then. */
export function deckNotebookSource(scope: string, name: string, now: string): AiNotebookSource {
  return { key: scope, kind: "deck", ref: name, hash: null, selectedIds: [], ticked: true, added: now };
}

export function tickedSources(sources: readonly AiNotebookSource[]): AiNotebookSource[] {
  return sources.filter((s) => s.ticked);
}

/** The source a card belongs to; cards from before notebooks belong to the first. */
export function cardSourceKey(
  card: { sourceKey?: string | null },
  sources: readonly AiNotebookSource[],
): string | null {
  return card.sourceKey ?? sources[0]?.key ?? null;
}

/** A source's name for lists: the file or note name without its extension, a deck's whole name. */
export function sourceTitle(source: Pick<AiNotebookSource, "ref"> & Partial<Pick<AiNotebookSource, "kind">>): string {
  if (source.kind === "deck") return source.ref;
  const name = source.ref.split("/").pop() ?? source.ref;
  return name.replace(/\.(md|markdown|pdf)$/i, "");
}

/** The sources Studio makes cards from; decks are there for the chat. */
export function studioSourcesOf(sources: readonly AiNotebookSource[]): AiNotebookSource[] {
  return sources.filter((s) => !isDeckSource(s));
}

/** What Studio says about ticked decks; "" when none is ticked. */
export function studioDeckLine(ticked: readonly AiNotebookSource[]): string {
  const others = studioSourcesOf(ticked);
  if (others.length === ticked.length) return "";
  const t = notebookStrings();
  return others.length === 0
    ? t.studioOnlyDecks
    : I18n.format(t.studioDeckNote, { sources: joinedNames(others.map(sourceTitle)), count: ticked.length - others.length });
}

// --- Actions ---------------------------------------------------------------

function notebookStrings() {
  return I18n.t.modals.aiGenerator.notebook;
}

function sectionRange(section: Pick<AiQuestionSection, "startPage" | "endPage">): string {
  return section.startPage === section.endPage
    ? `${section.startPage}`
    : `${section.startPage}–${section.endPage}`;
}

/** The name a set goes by in Studio, built from the action that made it. */
export function actionLabel(action: AiTurnAction): string {
  const t = notebookStrings();
  switch (action.id) {
    case "flashcards":
      if (action.scope) return I18n.format(t.setFlashcardsScope, { scope: action.scope });
      // Counted here rather than stored, so the name follows the reader's language.
      return action.sources.length > 1
        ? I18n.format(t.setFlashcardsScope, { scope: I18n.format(t.scopeSources, { count: action.sources.length }) })
        : t.setFlashcards;
    case "questions":
      return action.sections.length === 1
        ? I18n.format(t.setQuestionsScope, { scope: action.sections[0].title })
        : I18n.format(t.setQuestionsSections, { count: action.sections.length });
    case "fill_gaps":
      return action.ideas.length > 0
        ? I18n.format(t.setFillGapsIdeas, { count: action.ideas.length })
        : I18n.format(t.setFillGapsPages, { count: action.pages.length });
    case "passage":
      return action.page === null ? t.setPassage : I18n.format(t.setPassagePage, { page: action.page });
    case "misses":
      return action.pages.length > 0
        ? I18n.format(t.setMissesPages, { pages: formatPageList(action.pages) })
        : t.setMisses;
    case "more":
      return t.setMore;
    case "overview":
      return t.overview;
  }
}

const AMOUNT_INSTRUCTION = {
  fewer: "Write fewer cards than usual: only the essentials.",
  standard: "",
  more: "Write more cards than usual, including details and worked examples.",
} as const;

/**
 * The instruction a round of this action sends to the model. Built when the
 * round runs and never shown or stored; the set's label stands for it.
 * `section` picks one section of a Questions action, which runs a round each.
 */
export function actionInstruction(action: AiTurnAction, section?: AiQuestionSection): string {
  switch (action.id) {
    case "flashcards": {
      // With no source the focus is the whole brief: a notebook started from a topic.
      const focus = action.focus?.trim();
      const brief = focus ? (action.sources.length === 0 ? `Write flashcards about: ${focus}.` : `Focus on: ${focus}.`) : "";
      return [AMOUNT_INSTRUCTION[action.amount], brief].filter(Boolean).join(" ");
    }
    case "questions": {
      const target = section ?? action.sections[0];
      if (!target) return "";
      const sizes = action.style === "scenario" ? scenarioSizes(target.count) : [];
      if (sizes.length === 0) {
        return `Write ${target.count} multiple-choice questions on "${target.title}", pages ${sectionRange(target)}.`;
      }
      const each = sizes.length === 1 ? `${sizes[0]} questions` : `${sizes.slice(0, -1).join(", ")} and ${sizes[sizes.length - 1]} questions`;
      return `Write ${sizes.length} ${sizes.length === 1 ? "scenario" : "scenarios"} on "${target.title}", pages ${sectionRange(target)}, with ${each}.`;
    }
    case "fill_gaps": {
      const parts: string[] = [];
      if (action.ideas.length > 0) {
        const terms = action.ideas.map((i) => (i.page ? `${i.term} (p. ${i.page})` : i.term)).join(", ");
        parts.push(`Write cards for these concepts, which have no card yet: ${terms}.`);
      }
      if (action.pages.length > 0) {
        parts.push(`Make cards for the material on pages ${formatPageList(action.pages)}, which has none yet.`);
      }
      return parts.join(" ");
    }
    case "passage":
      return "Write flashcards from this passage.";
    case "misses":
      if (action.terms.length > 0) return `Write flashcards for what I got wrong: ${action.terms.join(", ")}.`;
      return `Write flashcards for what I got wrong: pages ${formatPageList(action.pages)}.`;
    case "more":
      return "";
    case "overview":
      return OVERVIEW_QUESTION;
  }
}

/** The question behind a notebook's overview. Answered like any other, never shown. */
export const OVERVIEW_QUESTION =
  "Give a short overview of the source in two or three sentences: what it covers, and which parts the cards already made cover and which have none yet. No lists.";

/** The overview's question before any card exists, so the answer doesn't remark on missing cards. */
export const OVERVIEW_QUESTION_NO_CARDS =
  "Give a short overview of the source in two or three sentences: what it covers. No lists.";

/** The overview's question when only decks are read. */
export const OVERVIEW_QUESTION_DECK =
  "Give a short overview of these flashcards in two or three sentences: what they cover and how they are grouped. Cite one card for each topic you name. No lists.";

/** Questions actions make exam questions; every other action makes flashcards. */
export function actionCardType(action: AiTurnAction | null): "basic" | "mcq" {
  return action?.id === "questions" ? "mcq" : "basic";
}

/** What a round of this action asks for. A section too small to share a scenario gets single questions. */
export function actionForm(action: AiTurnAction | null, section?: AiQuestionSection): GenerationForm {
  if (action?.id !== "questions") return "basic";
  if (action.style !== "scenario") return "mcq";
  const target = section ?? action.sections[0];
  return target && scenarioSizes(target.count).length > 0 ? "scenario" : "mcq";
}

// --- Sets and chat ---------------------------------------------------------

export type StudioSetKind = "action" | "prompt" | "chat" | "loose";

/** One Studio output: an action and every round it produced, or the cards made from the chat. */
export interface StudioSet {
  /** The block that owns it: the action or prompt, or "chat" / "loose". */
  id: string;
  kind: StudioSetKind;
  /** The action's turn id, which a later "more" action names. */
  turnId: string | null;
  action: AiTurnAction | null;
  /** The prompt a set from before notebooks was asked with. */
  prompt: string | null;
  roundIds: string[];
  /** Rows of its rounds in order, without rounds a refinement replaced. */
  rowIds: string[];
}

export const CHAT_SET_ID = "chat";
const LOOSE_SET_ID = "loose";

/**
 * Sets, newest first, from a thread. A round belongs to its owner, else to the
 * turn before it; a "more" action adds to the set it names; rounds of cards made
 * from chat answers form the chat set.
 */
export function studioSets(
  blocks: readonly ThreadBlock[],
  originOf: (rowId: string) => CardOrigin | undefined,
): StudioSet[] {
  const gone = supersededIds(blocks);
  const byTurnId = new Map<string, StudioSet>();
  const sets = new Map<string, StudioSet>();
  const order: string[] = [];
  const open = (set: StudioSet): StudioSet => {
    if (!sets.has(set.id)) {
      sets.set(set.id, set);
      order.push(set.id);
    }
    return sets.get(set.id) as StudioSet;
  };
  const turnBlocks = new Map<string, ThreadBlock>();
  let current: string | null = null;
  for (const b of blocks) {
    if (b.kind === "result") {
      const ownerId: string | null = b.ownerId ?? current;
      const isChat = b.rowIds.length > 0 && b.rowIds.every((id) => isChatOrigin(originOf(id)));
      let set: StudioSet;
      const owner = ownerId ? turnBlocks.get(ownerId) : undefined;
      if (isChat || owner?.kind === "answer") {
        set = open(emptySet(CHAT_SET_ID, "chat"));
      } else if (owner?.kind === "action") {
        const target = owner.action.id === "more" ? byTurnId.get(owner.action.of) : undefined;
        set =
          target ??
          open({ ...emptySet(owner.id, "action"), turnId: owner.turnId, action: owner.action });
        if (!target) byTurnId.set(owner.turnId, set);
      } else if (owner?.kind === "prompt") {
        set = open({ ...emptySet(owner.id, "prompt"), prompt: owner.text });
      } else {
        set = open(emptySet(LOOSE_SET_ID, "loose"));
      }
      set.roundIds.push(b.id);
      if (!gone.has(b.id)) set.rowIds.push(...b.rowIds);
      continue;
    }
    turnBlocks.set(b.id, b);
    current = b.id;
  }
  return order
    .map((id) => sets.get(id) as StudioSet)
    .filter((set) => set.kind === "action" || set.rowIds.length > 0)
    .reverse();
}

function emptySet(id: string, kind: StudioSetKind): StudioSet {
  return { id, kind, turnId: null, action: null, prompt: null, roundIds: [], rowIds: [] };
}

/** One entry of the chat: a question, an answer, or the overview. */
export type ChatItem =
  | { kind: "question"; id: string; text: string }
  | Extract<ThreadBlock, { kind: "answer" }>;

/** The chat's entries in order: questions asked and their answers. Prompts that made cards are sets, not chat. */
export function chatItems(blocks: readonly ThreadBlock[]): ChatItem[] {
  const out: ChatItem[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === "answer") {
      out.push(b);
      continue;
    }
    if (b.kind !== "prompt") continue;
    const next = blocks[i + 1];
    // A prompt answered, or the last one still being answered, is a question.
    if (next?.kind === "answer" || (next === undefined && i === blocks.length - 1)) {
      out.push({ kind: "question", id: b.id, text: b.text });
    }
  }
  return out;
}

/** The thread without its chat: questions and answers go; the overview, Studio's turns and every card stay. */
export function withoutChat(blocks: readonly ThreadBlock[]): ThreadBlock[] {
  return blocks.filter((b, i) => {
    if (b.kind === "answer") return b.action?.id === "overview";
    return !(b.kind === "prompt" && blocks[i + 1]?.kind === "answer");
  });
}

/** The newest overview in the thread, if one was made. */
export function latestOverview(blocks: readonly ThreadBlock[]): Extract<ThreadBlock, { kind: "answer" }> | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "answer" && b.action?.id === "overview") return b;
  }
  return undefined;
}

/** A set's display name: its action's label, its prompt, or the chat set's name. */
export function setLabel(set: StudioSet): string {
  const t = notebookStrings();
  if (set.kind === "chat") return t.setChat;
  if (set.action) return actionLabel(set.action);
  if (set.prompt) return set.prompt.length > 48 ? `${set.prompt.slice(0, 47).trimEnd()}…` : set.prompt;
  return t.setFlashcards;
}

/** An id for a new action turn, unique within its notebook. */
export function newTurnId(now: Date = new Date()): string {
  return `t${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** The line under an answer over long sources: "Read pp. 61–64 · §3 · Methods". */
export function readLabel(read: ChatRead): string {
  const t = I18n.t.modals.aiGenerator;
  const parts: string[] = [];
  if (read.pages.length === 1) parts.push(I18n.format(t.pageChip, { page: read.pages[0] }));
  else if (read.pages.length > 1) parts.push(I18n.format(t.hub.pages, { range: formatPageList(read.pages) }));
  parts.push(...read.sections.slice(0, 3));
  if (read.sections.length > 3) parts.push("…");
  if (read.cards?.length) parts.push(readCardsLabel(read.cards));
  return I18n.format(t.notebook.read, { pages: parts.join(" · ") });
}
