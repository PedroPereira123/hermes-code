const withUnixNewlines = (text: string) => text.replaceAll("\r\n", "\n");

const rawValue = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? withUnixNewlines(value) : "";
};

export const formText = (form: FormData, name: string) => rawValue(form, name).trim();

/** One entry per line, ignoring blank ones. */
export const formLines = (form: FormData, name: string) =>
  rawValue(form, name)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export const formChecked = (form: FormData, name: string) => form.get(name) !== null;

/** The number typed, or `null` for a blank or malformed field. */
export const formNumber = (form: FormData, name: string) => {
  const text = formText(form, name);
  const value = Number(text);
  return text === "" || !Number.isFinite(value) ? null : value;
};

/**
 * Whether the user edited a field away from what it first showed. Sending only edited fields
 * matters: rewriting a delivery's content, even with the same words, can undo its acceptance.
 */
export const formEdited = (form: FormData, name: string, shown: string) =>
  rawValue(form, name) !== withUnixNewlines(shown);

/** A stored due date as a date input shows it, which refuses a value that carries a time. */
export const dateInputValue = (due: string | null | undefined) => due?.slice(0, 10) ?? "";

/** The text fields edited away from what the form first showed, by name. */
export const editedTexts = <K extends string>(form: FormData, shown: Readonly<Record<K, string>>) =>
  Object.fromEntries(
    Object.entries<string>(shown)
      .filter(([name, value]) => formEdited(form, name, value))
      .map(([name]) => [name, formText(form, name)]),
  ) as { readonly [Key in K]?: string };

/** A list as a text area shows it, one entry per line. */
export const linesValue = (lines: ReadonlyArray<string> | undefined) => (lines ?? []).join("\n");

/** As `editedTexts`, for fields that hold one entry per line. */
export const editedLines = <K extends string>(
  form: FormData,
  shown: Readonly<Record<K, ReadonlyArray<string>>>,
) =>
  Object.fromEntries<ReadonlyArray<string>>(
    Object.entries<ReadonlyArray<string>>(shown)
      .filter(([name, value]) => formEdited(form, name, linesValue(value)))
      .map(([name]) => [name, formLines(form, name)]),
  ) as { readonly [Key in K]?: ReadonlyArray<string> };

/** Every value chosen among checkboxes that share a name. */
export const formChoices = (form: FormData, name: string) =>
  form.getAll(name).filter((value) => typeof value === "string");

/**
 * A percentage with one decimal, never rounded up: 99.96 must not read as 100. The server averages
 * by weight in floating point, so a finished group can arrive as 99.99999999999999, which is 100.
 * The tolerance covers that error alone. Work left that is lighter than it rounds to 100 already on
 * the server, so a caller that knows that some is left says so with `allowHundred`.
 */
export const shownPercent = (value: number, allowHundred = true) =>
  allowHundred && value >= 100 - 1e-12 ? 100 : Math.min(99.9, Math.floor(value * 10 + 1e-11) / 10);

/** Weighted completion, which reads as 100 only once every counted activity is complete. */
export const shownCompletion = ({
  completion,
  done,
  count,
}: {
  readonly completion: number;
  readonly done: number;
  readonly count: number;
}) => shownPercent(completion, !(count > 0 && done < count));
