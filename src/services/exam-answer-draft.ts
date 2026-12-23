import { hasInk, type InkStroke } from "../utils/ink";
import type { ExamAnswerImage, ExamGivenAnswer } from "./ExamAttempt";

/** How a question in the student's own words is answered. */
export type ExamAnswerWay = "type" | "draw" | "picture";

/** What was entered each way; only the way on screen counts as the answer. */
export interface ExamAnswerDraft {
  way: ExamAnswerWay;
  text: string;
  strokes: InkStroke[];
  picture: ExamAnswerImage | null;
}

/** What a picture is called where nothing was read from it. */
export interface ExamPictureNames {
  drawing: string;
  picture: string;
}

export function emptyAnswerDraft(): ExamAnswerDraft {
  return { way: "type", text: "", strokes: [], picture: null };
}

/** The draft as the answer to grade. A drawing is encoded when it is first looked at, not after every stroke. */
export function answerFromDraft(
  draft: ExamAnswerDraft,
  names: ExamPictureNames,
  encodeDrawing: (strokes: readonly InkStroke[]) => string
): ExamGivenAnswer {
  const { way, text, strokes, picture } = draft;
  if (way === "draw" && hasInk(strokes)) {
    let data: string | null = null;
    const image: ExamAnswerImage = {
      mimeType: "image/png",
      get dataBase64() {
        return (data ??= encodeDrawing(strokes));
      },
    };
    return { kind: "picture", image, label: names.drawing, selfVerdict: null };
  }
  if (way === "picture" && picture) return { kind: "picture", image: picture, label: names.picture, selfVerdict: null };
  return { kind: "typed", text: way === "type" ? text : "", selfVerdict: null };
}

export function answerImageUrl(image: ExamAnswerImage): string {
  return `data:${image.mimeType};base64,${image.dataBase64}`;
}

/** Drawings are PNGs in dark ink on white, which a dark screen shows inverted; other pictures are JPEGs. */
export function isDrawnAnswer(image: ExamAnswerImage): boolean {
  return image.mimeType === "image/png";
}
