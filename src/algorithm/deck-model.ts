import type { FsrsWeightSet } from "../database/types";
import type { IDatabaseService } from "../database/DatabaseService.interface";
import { FSRS7_SET_VERSION, usableTrainedWeights, type FSRSProfile } from "./fsrs-weights";
import { FSRS7_DEFAULT_WEIGHTS, validateFsrs7Weights } from "./fsrs7";

/** The model a deck schedules with and its weights. */
export interface DeckModel {
  model: "fsrs-6" | "fsrs-7";
  weights: number[];
  trained: boolean;
  /** The weight set it came from; null for default weights. */
  setId: string | null;
}

/** The sets in use: FSRS-7's, and FSRS-6's for decks trained before FSRS-7. */
export interface ActiveModelSets {
  fsrs7: FsrsWeightSet | null;
  fsrs6: FsrsWeightSet | null;
}

export async function activeModelSets(db: Pick<IDatabaseService, "getActiveTrainedWeightSet">): Promise<ActiveModelSets> {
  const [fsrs7, fsrs6] = await Promise.all([db.getActiveTrainedWeightSet(FSRS7_SET_VERSION), db.getActiveTrainedWeightSet()]);
  return { fsrs7, fsrs6 };
}

/**
 * FSRS-7 schedules every deck: a Trained profile with the FSRS-7 set in use, others with the default weights.
 * A Trained profile with only an FSRS-6 set keeps it until training again, as it predicts better than the defaults.
 */
export function deckModel(profile: FSRSProfile, sets: ActiveModelSets): DeckModel {
  if (profile === "TRAINED") {
    if (sets.fsrs7 && validateFsrs7Weights(sets.fsrs7.weights)) {
      return { model: "fsrs-7", weights: sets.fsrs7.weights, trained: true, setId: sets.fsrs7.id };
    }
    const fsrs6 = usableTrainedWeights(sets.fsrs6);
    if (sets.fsrs6 && fsrs6) return { model: "fsrs-6", weights: fsrs6, trained: true, setId: sets.fsrs6.id };
  }
  return { model: "fsrs-7", weights: [...FSRS7_DEFAULT_WEIGHTS], trained: false, setId: null };
}
