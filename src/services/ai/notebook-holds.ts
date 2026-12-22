/**
 * Which screen has a notebook open. A check or an answer can end after its screen was left,
 * and must then reach the copy in use instead of overwriting it.
 */
export class NotebookHolds<T extends object> {
  private readonly open = new Map<string, T>();
  /** How often each notebook was opened, and which opening each screen had. */
  private readonly openings = new Map<string, number>();
  private readonly mine = new WeakMap<T, { id: string; opening: number }>();

  take(id: string, screen: T): void {
    const opening = (this.openings.get(id) ?? 0) + 1;
    this.openings.set(id, opening);
    this.mine.set(screen, { id, opening });
    this.open.set(id, screen);
  }

  leave(screen: T): void {
    for (const [id, holder] of this.open) if (holder === screen) this.open.delete(id);
  }

  /** The screen the notebook is open in now. */
  holder(id: string): T | undefined {
    return this.open.get(id);
  }

  /** Whether nobody opened the notebook after this screen, so its copy is still the newest. */
  isLatest(id: string, screen: T): boolean {
    const own = this.mine.get(screen);
    return (own?.id === id ? own.opening : 0) === (this.openings.get(id) ?? 0);
  }
}
