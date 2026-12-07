/** How many characters of the program line to show on each side of the failure. */
const WINDOW = 60;

interface LocatedError {
  readonly kind: string;
  readonly message: string;
  readonly location?: { readonly line: number; readonly column: number } | undefined;
}

/**
 * The parser says "Unexpected token" at a line and column, which in a one-line program of several
 * hundred characters tells the model nothing. Showing the text at that spot lets it see, say, a
 * missing bracket without guessing at the language subset. Columns are 1-based.
 */
export const pointAtSource = <E extends LocatedError>(code: string, error: E): E => {
  if (error.kind !== "ParseError" && error.kind !== "UnsupportedSyntax") return error;
  const { location } = error;
  if (location === undefined) return error;
  const line = code.split(/\r\n|\r|\n/)[location.line - 1];
  if (line === undefined) return error;
  const index = Math.min(Math.max(location.column - 1, 0), line.length);
  const start = Math.max(0, index - WINDOW);
  const end = Math.min(line.length, index + WINDOW);
  const shown = `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
  const caret = " ".repeat(index - start + (start > 0 ? 1 : 0)) + "^";
  return { ...error, message: `${error.message}\n  ${shown}\n  ${caret}` };
};
