export interface PlanTodoRow {
  id: string;
  /** Null when the row has no `status:`. */
  status: string | null;
  /** Raw value of each key, quotes kept. */
  fields: Record<string, string>;
}
export function planFrontmatter(raw: unknown): string | null;
export function unquoteScalar(raw: unknown): string;
export function planTodoRows(frontmatter: string | null): PlanTodoRow[];
