import { T } from "gt-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";

import { useFormattingLocale } from "../i18n/I18nProvider";
import type { HermesClient, HermesOutput } from "./hermesRpc";

/** What every write to an existing project names. */
export interface HermesWriteBase {
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly expectedRevision: number;
  readonly lineageId: string;
}

/** The open project, as the server last returned it, and the ways a tab may act on it. */
export interface HermesWorkspace {
  readonly rpc: HermesClient;
  readonly roadmap: HermesOutput<"roadmapGet">;
  readonly busy: boolean;
  /** Whether this session may send a briefing. Without an answer, it may. */
  readonly canSendBriefing?: boolean;
  /** The environment of the live session, the only one whose T3 sessions Hermes can look at. */
  readonly environmentId?: string | undefined;
  /** Runs one write and reloads the project. Resolves to `null` when the server refused it. */
  readonly write: <A>(
    operation: string,
    run: (base: HermesWriteBase) => Promise<A>,
  ) => Promise<A | null>;
  /**
   * Runs one read. Resolves to `null` when it failed; the page already shows why. Once `isCurrent`
   * says that nobody waits for it any more, its answer and its failure are both dropped.
   */
  readonly read: <A>(run: () => Promise<A>, isCurrent?: () => boolean) => Promise<A | null>;
}

export function HermesTextField({
  label,
  name,
  multiline = false,
  type = "text",
  defaultValue = "",
  value,
  required = false,
  step,
  min,
  max,
  maxLength,
  pattern,
  onValueChange,
}: {
  readonly label: string;
  readonly name: string;
  readonly multiline?: boolean;
  readonly type?: "text" | "number" | "date";
  readonly defaultValue?: string;
  /** Set together with `onValueChange` when the caller holds the value. One line only. */
  readonly value?: string;
  readonly required?: boolean;
  readonly step?: string;
  readonly min?: string;
  readonly max?: string;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly onValueChange?: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {multiline ? (
        <Textarea id={id} name={name} rows={2} defaultValue={defaultValue} required={required} />
      ) : (
        <Input
          nativeInput
          id={id}
          name={name}
          type={type}
          {...(value === undefined ? { defaultValue } : { value })}
          required={required}
          onChange={(event) => onValueChange?.(event.currentTarget.value)}
          {...(step === undefined ? {} : { step })}
          {...(min === undefined ? {} : { min })}
          {...(max === undefined ? {} : { max })}
          {...(maxLength === undefined ? {} : { maxLength })}
          {...(pattern === undefined ? {} : { pattern })}
        />
      )}
    </div>
  );
}

export interface HermesOption {
  readonly value: string;
  readonly text: string;
}

function HermesSelect({ children, ...props }: ComponentProps<"select">) {
  return (
    <select
      {...props}
      className="h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-foreground text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-64"
    >
      {children}
    </select>
  );
}

export function HermesSelectField({
  label,
  name,
  options,
  defaultValue,
  value,
  required = false,
  onValueChange,
}: {
  readonly label: string;
  readonly name: string;
  readonly options: ReadonlyArray<HermesOption>;
  readonly defaultValue?: string;
  /** Set together with `onValueChange` when the caller holds the value. */
  readonly value?: string;
  readonly required?: boolean;
  readonly onValueChange?: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <HermesSelect
        id={id}
        name={name}
        {...(value === undefined ? { defaultValue } : { value })}
        required={required}
        onChange={(event) => onValueChange?.(event.currentTarget.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.text}
          </option>
        ))}
      </HermesSelect>
    </div>
  );
}

export function HermesCheckboxField({
  label,
  name,
  defaultChecked = false,
  checked,
  onCheckedChange,
}: {
  readonly label: string;
  readonly name: string;
  readonly defaultChecked?: boolean;
  /** Set together with `onCheckedChange` when the caller holds the value. */
  readonly checked?: boolean;
  readonly onCheckedChange?: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        name={name}
        type="checkbox"
        {...(checked === undefined ? { defaultChecked } : { checked })}
        onChange={(event) => onCheckedChange?.(event.currentTarget.checked)}
        className="size-4 accent-primary"
      />
      <Label htmlFor={id}>{label}</Label>
    </div>
  );
}

/** A required field holding only spaces passes the browser's check, and the server refuses it. */
const reportBlankFields = (form: HTMLFormElement) => {
  const blank = [...form.elements].filter(
    (field): field is HTMLInputElement | HTMLTextAreaElement =>
      (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
      field.required &&
      field.value.trim() === "",
  );
  for (const field of blank) field.value = "";
  return !form.reportValidity();
};

/**
 * A native form that hands over its data. It clears itself once `onSend` reports that the server
 * accepted it, and keeps what was typed when it did not. `buttons` replaces the single submit
 * button when the form can be sent in more than one way.
 */
export function HermesForm({
  label,
  submit,
  buttons,
  busy,
  onSend,
  children,
}: {
  readonly label: string;
  readonly submit?: ReactNode;
  readonly buttons?: ReactNode;
  readonly busy: boolean;
  readonly onSend: (form: FormData) => Promise<boolean>;
  readonly children: ReactNode;
}) {
  return (
    <form
      aria-label={label}
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const element = event.currentTarget;
        if (busy || reportBlankFields(element)) return;
        const { nativeEvent } = event;
        const submitter = nativeEvent instanceof SubmitEvent ? nativeEvent.submitter : null;
        void onSend(new FormData(element, submitter)).then((accepted) => {
          if (accepted) element.reset();
        });
      }}
    >
      {children}
      <div className="flex flex-wrap gap-2">
        {buttons ?? (
          <Button type="submit" size="sm" disabled={busy}>
            {submit}
          </Button>
        )}
      </div>
    </form>
  );
}

/**
 * A destructive action asked twice, in place, so no browser dialog blocks the page. The question
 * belongs to one target: it closes as soon as `targetKey` names another project, revision or record.
 */
export function HermesConfirm({
  targetKey,
  trigger,
  triggerLabel,
  question,
  confirm,
  busy,
  onConfirm,
}: {
  /** Everything that identifies what the action would destroy, and the state it was read in. */
  readonly targetKey: string;
  readonly trigger: ReactNode;
  /** Names the target when several identical buttons are on screen. */
  readonly triggerLabel: string;
  readonly question: ReactNode;
  readonly confirm: ReactNode;
  readonly busy: boolean;
  readonly onConfirm: () => void;
}) {
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const asking = confirmedFor === targetKey;
  // Forgotten for good, or the question would open by itself when the first target came back.
  if (confirmedFor !== null && !asking) setConfirmedFor(null);
  if (!asking) {
    return (
      <Button
        size="sm"
        variant="destructive-outline"
        aria-label={triggerLabel}
        disabled={busy}
        onClick={() => setConfirmedFor(targetKey)}
      >
        {trigger}
      </Button>
    );
  }
  return (
    <div
      role="group"
      aria-label={triggerLabel}
      className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm"
    >
      <div>{question}</div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => {
            if (confirmedFor !== targetKey) return;
            setConfirmedFor(null);
            onConfirm();
          }}
        >
          {confirm}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setConfirmedFor(null)}>
          <T>Cancel</T>
        </Button>
      </div>
    </div>
  );
}

/** A titled block of the panel, reachable by its heading. */
export function HermesSection({
  heading,
  children,
}: {
  readonly heading: ReactNode;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <h2 id={id} className="font-semibold text-base">
        {heading}
      </h2>
      {children}
    </section>
  );
}

/** One labelled value, absent when empty. It may be anyone's text, so it is only a text node. */
export function HermesFact({
  label,
  children,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  if (children === undefined || children === null || children === "") return null;
  return (
    <div className="flex min-w-0 flex-wrap gap-x-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd dir="auto" className="min-w-0 wrap-anywhere whitespace-pre-wrap">
        {children}
      </dd>
    </div>
  );
}

/** A stored date in the reader's language. A date with no time must not shift with the zone. */
export function HermesDate({ value }: { readonly value: string }) {
  const locale = useFormattingLocale();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const format = new Intl.DateTimeFormat(
    locale,
    value.length <= 10
      ? { dateStyle: "medium", timeZone: "UTC" }
      : { dateStyle: "medium", timeStyle: "short" },
  );
  return <time dateTime={value}>{format.format(date)}</time>;
}
